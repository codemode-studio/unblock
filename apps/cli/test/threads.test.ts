import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { AccessLevel } from "@unblock/contracts/caller";
import { THREAD_CREDENTIAL_ENV } from "@unblock/contracts/kernel";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { StreamItem } from "@unblock/contracts/stream";
import { BUNDLED_MODEL_MANIFEST } from "@unblock/orchestration/provider/ModelManifest";
import { SERVER_FAILURE_INTERRUPT_NOTE } from "@unblock/orchestration/orchestration/RestartBackgroundNote";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import { breakClaude, holdClaude, lastPrint } from "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const TWIN = NodeURL.fileURLToPath(new URL("./fixtures/scripted-twin", import.meta.url));
const CLAUDE_OFF = NodeURL.fileURLToPath(new URL("./fixtures/agent-claude-off", import.meta.url));
const SLOW = { timeout: 30_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const folder = () => NodePath.join(home, "project");

/** Copies the scripted agent into the space as its own files, as a user's extension is. */
const copyScripted = () => {
  const target = NodePath.join(extensions(), "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

const gitConfigAllowingLocalSubmodules = () => NodePath.join(home, "gitconfig");

const logWaiters = new Set<(line: string) => void>();

/** The next line the kernel logs that has every one of `parts`. */
const logged = (...parts: ReadonlyArray<string>) =>
  new Promise<string>((resolve) => {
    const waiter = (line: string) => {
      if (!parts.every((part) => line.includes(part))) return;
      logWaiters.delete(waiter);
      resolve(line);
    };
    logWaiters.add(waiter);
  });

const startKernel = async () => {
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      GIT_CONFIG_GLOBAL: gitConfigAllowingLocalSubmodules(),
      [THREAD_CREDENTIAL_ENV]: "a credential in the kernel's own environment",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  lines.on("line", (line) => {
    for (const waiter of logWaiters) waiter(line);
  });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
};

const stopKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
};

const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

type Extensions = ReadonlyMap<string, ExtensionStatus>;
const none = (): Extensions => new Map();

const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(none, (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      }),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const bothActive = until(
  (all) =>
    all.get("threads")?.state === "active" &&
    all.get("scripted")?.state === "active" &&
    all.get("agent-claude")?.state === "active",
);

const invoke = <A>(id: string, input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

interface Payload {
  readonly id?: string;
  readonly type?: string;
  readonly role?: string;
  readonly text?: string;
  readonly streaming?: boolean;
  readonly status?: string;
  readonly createdBy?: string;
  readonly creationSource?: string;
  readonly failure?: { readonly message: string };
  readonly appRunOrdinal?: number | null;
  readonly checkpointId?: string | null;
  readonly files?: ReadonlyArray<{ readonly path: string }>;
}

/** The parts of `threads.thread` and `threads.shell` items these tests read. */
interface Item {
  readonly kind: string;
  readonly sequence?: number;
  readonly event?: { readonly type: string; readonly payload: Payload };
  readonly target?: string;
  readonly id?: string;
  readonly offset?: number;
  readonly chunk?: string;
  readonly live?: boolean;
  readonly done?: boolean;
  readonly projection?: {
    readonly messages: ReadonlyArray<{ id: string; text: string; streaming: boolean }>;
  };
  readonly thread?: ShellThread;
  readonly threadId?: string;
  readonly row?: SidebarRow;
  readonly rows?: ReadonlyArray<SidebarRow>;
  readonly olderSettled?: ReadonlyArray<{ readonly projectId: string; readonly count: number }>;
  readonly snapshot?: {
    readonly threads: ReadonlyArray<ShellThread>;
    readonly olderSettled?: {
      readonly counts: ReadonlyArray<{ readonly projectId: string; readonly count: number }>;
    };
  };
}

interface ShellThread {
  readonly id: string;
  readonly status: string;
  readonly runtimeMode?: string;
  readonly modelSelection?: { readonly instanceId: string; readonly model: string };
  readonly title?: string;
  readonly pinnedAt?: string | null;
  readonly pinOrderKey?: string | null;
  readonly activeOrderKey?: string | null;
  readonly snoozedUntil?: string | null;
  readonly autoSettleDisabledAt?: string | null;
  readonly lastVisitedAt?: string | null;
  readonly latestRunCompletedAt?: string | null;
  readonly titleRegeneration?: unknown;
  readonly lastTitleRegeneration?: { readonly status: string } | null;
}

interface SidebarRow {
  readonly threadId: string;
  readonly title: string;
  readonly section: string;
  readonly needsYou: string | null;
  readonly working: boolean;
  readonly workingSince: string | null;
  readonly wakesAt: string | null;
  readonly settledAt: string | null;
}

/** Whether a person has not seen the thread's last completed run. */
const unread = (row: ShellThread) =>
  Date.parse(row.lastVisitedAt ?? "") < Date.parse(row.latestRunCompletedAt ?? "");

interface Seen {
  readonly sequence: number;
  readonly item: Item;
}

/** Subscribes in the background and keeps what arrived, so a test can wait for an item. */
const follow = (id: string, input: object, after?: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StreamItem>();
    const ready = yield* Deferred.make<void>();
    yield* client["stream.subscribe"]({
      id,
      input,
      ...(after === undefined ? {} : { after }),
    }).pipe(
      Stream.runForEach((item) =>
        Effect.andThen(Queue.offer(items, item), Deferred.succeed(ready, undefined)),
      ),
      Effect.ensuring(Deferred.succeed(ready, undefined)),
      Effect.forkScoped,
    );
    if (after === undefined) yield* Deferred.await(ready);
    const seen: Array<Seen> = [];
    const next = Effect.map(Queue.take(items), ({ sequence, item }) => {
      // `threads.thread` and `threads.shell` declare these items' Schemas.
      const entry = { sequence, item: item as Item };
      seen.push(entry);
      return entry;
    });
    const waitFor = (predicate: (item: Item) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const entry = yield* next;
          if (predicate(entry.item)) return entry;
        }
      });
    return { seen, next, waitFor };
  });

const watchThread = (threadId: string, after?: number) =>
  follow(
    "threads.thread",
    { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true },
    after,
  );

const event =
  (type: string, payload: (payload: Payload) => boolean = () => true) =>
  (item: Item) =>
    item.kind === "event" && item.event?.type === type && payload(item.event.payload);
const runEnded = (runId: string, status: string) =>
  event("run.updated", (ended) => ended.id === runId && ended.status === status);
const runSettled = (runId: string) =>
  event(
    "run.updated",
    (updated) =>
      updated.id === runId &&
      ["completed", "failed", "interrupted", "cancelled"].includes(updated.status ?? ""),
  );
interface Listed {
  readonly id: string;
  readonly available: boolean;
  readonly reason?: string;
}
const claudeIn = (all: ReadonlyArray<Listed>) => all.find((agent) => agent.id === "claudeAgent");
const listedClaude = Effect.map(invoke<ReadonlyArray<Listed>>("threads.providers", {}), claudeIn);
const threadStatus = (threadId: string, status: string) => (item: Item) =>
  item.kind === "thread.updated" && item.thread?.id === threadId && item.thread.status === status;

const listPage = (cursor?: string) =>
  invoke<{ threads: ReadonlyArray<{ threadId: string }>; nextCursor: string | null }>(
    "threads.list",
    { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
  );
const createAt = (path: string) =>
  invoke<{ threadId: string }>("threads.create", {
    folder: path,
    modelSelection: { instanceId: "scripted", model: "scripted-model" },
    accessMode: "full-access",
  });
const refusal = (path: string) =>
  Effect.map(Effect.flip(createAt(path)), (error) =>
    error._tag === "CommandFailed" ? error.reason : error._tag,
  );
const projectOf = (path: string) =>
  Effect.flatMap(createAt(path), ({ threadId }) =>
    Effect.map(
      invoke<{ projection: { thread: { projectId: string } } }>("threads.get", {
        threadId,
      }),
      (detail) => detail.projection.thread.projectId,
    ),
  );
const createThreadIn = (accessMode: string, title?: string) =>
  Effect.suspend(() =>
    invoke<{ threadId: string }>("threads.create", {
      folder: folder(),
      modelSelection: { instanceId: "scripted", model: "scripted-model" },
      accessMode,
      ...(title === undefined ? {} : { title }),
    }),
  ).pipe(Effect.map(({ threadId }) => threadId));
const createThread = createThreadIn("full-access");
interface Sent {
  readonly runId: string;
  readonly status: string;
  readonly delivery: string;
}
const send = (threadId: string, text: string, mode?: string) =>
  invoke<Sent>("threads.send", { threadId, text, ...(mode === undefined ? {} : { mode }) });
const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    text: string;
    accessMode: string;
    model: string;
    cwd: string | null;
    extraRoots: ReadonlyArray<string>;
    instructions: string;
    mcp?: { url: string; authorization: string; readOnlyTools: ReadonlyArray<string> };
    environment: Record<string, string>;
  }>("scripted.next-turn", { threadId });
const complete = (turn: number) => invoke("scripted.complete", { turn });
const userMessages = (threadId: string) =>
  Effect.map(
    invoke<{ projection: { messages: ReadonlyArray<Payload> } }>("threads.get", { threadId }),
    ({ projection }) =>
      projection.messages
        .filter((message) => message.role === "user")
        .map(({ id, text }) => ({ id, text })),
  );
const sendAndFinish = (threadId: string, text: string, messageId: string) =>
  Effect.gen(function* () {
    yield* invoke("threads.send", { threadId, text, messageId });
    yield* complete((yield* nextTurn(threadId)).turn);
    yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
  });
const longAnswer = (turn: number) => `Turn ${turn} answer. ${"x".repeat(150_000)}`;

interface Waited {
  readonly status: string;
  readonly timedOut: boolean;
  readonly runId: string | null;
  readonly pendingRequestIds: ReadonlyArray<string>;
  readonly sequence: number;
  readonly next: string;
}

/** A thread whose first run streamed a text and a tool item, and the sequence it ended on. */
let streamed: { readonly threadId: string; readonly last: number } | undefined;
const streamedThread = () => {
  if (streamed === undefined) throw new Error("The streaming test did not run.");
  return streamed;
};

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "threads-"));
  NodeFS.mkdirSync(folder());
  NodeFS.mkdirSync(extensions(), { recursive: true });
  NodeFS.writeFileSync(
    gitConfigAllowingLocalSubmodules(),
    `[include]\n\tpath = ${process.env.GIT_CONFIG_GLOBAL}\n[protocol "file"]\n\tallow = always\n`,
  );
  copyScripted();
  await startKernel();
  await run(bothActive);
});

afterAll(async () => {
  await stopKernel();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const shown = (seen: ReadonlyArray<Seen>) => {
  const messages = new Map<string, { text: string; streaming: boolean }>();
  const answers: Array<string> = [];
  for (const { item } of seen) {
    if (item.kind === "snapshot") {
      messages.clear();
      for (const message of item.projection?.messages ?? []) messages.set(message.id, message);
      continue;
    }
    const payload = item.event?.payload;
    if (item.event?.type === "message.updated" && payload?.role === "assistant") {
      const text = payload.text ?? "";
      messages.set(payload.id ?? "", { text, streaming: payload.streaming === true });
      answers.push(text);
      continue;
    }
    if (item.kind !== "text-delta" || item.target !== "message") continue;
    const message = messages.get(item.id ?? "");
    const fits = message !== undefined && message.streaming && message.text.length === item.offset;
    if (!fits) {
      if (item.live === true) continue;
      throw new Error(`A stored delta does not fit: ${JSON.stringify(item)}`);
    }
    messages.set(item.id ?? "", {
      text: message.text + (item.chunk ?? ""),
      streaming: item.done !== true,
    });
    if (item.live !== true) answers.push(message.text + (item.chunk ?? ""));
  }
  return { answers, messages };
};
const shownAtStoredEvents = (seen: ReadonlyArray<Seen>) => shown(seen).answers;
const shownAnswer = (seen: ReadonlyArray<Seen>) => [...shown(seen).messages.values()].at(-1)?.text;

describe("the threads extension", () => {
  it(
    "streams a turn's text and tool item in order, and lists the thread as running, then completed",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const thread = yield* watchThread(threadId);
          yield* thread.waitFor((item) => item.kind === "snapshot");

          yield* send(threadId, "List the files");
          const { turn, runId, text } = yield* nextTurn(threadId);
          yield* shell.waitFor(threadStatus(threadId, "running"));

          const step = (command: string, input: object, predicate: (item: Item) => boolean) =>
            Effect.andThen(
              invoke(`scripted.${command}`, { turn, ...input }),
              thread.waitFor(predicate),
            );
          const tool = (status: string) =>
            event(
              "turn-item.updated",
              (item) => item.type === "command_execution" && item.status === status,
            );
          yield* step(
            "text",
            { itemId: "answer", text: "Looking.\n\n", completed: false },
            event("message.updated", (message) => message.role === "assistant"),
          );
          yield* step("tool", { itemId: "ls", command: "ls", completed: false }, tool("running"));
          yield* step(
            "tool",
            { itemId: "ls", command: "ls", output: "README.md\n", completed: true },
            tool("completed"),
          );
          yield* step(
            "text",
            { itemId: "answer", text: "Looking.\n\nOne file: README.md.", completed: true },
            (item) => item.kind === "text-delta",
          );
          yield* complete(turn);
          const ended = yield* thread.waitFor(runEnded(runId, "completed"));
          yield* shell.waitFor(threadStatus(threadId, "completed"));
          streamed = { threadId, last: ended.sequence };

          return {
            text,
            transcript: thread.seen.flatMap(({ item }) => {
              const payload = item.event?.payload;
              if (item.event?.type === "message.updated" && payload?.role === "assistant") {
                return [`text:${payload.text}`];
              }
              if (
                item.event?.type === "turn-item.updated" &&
                payload?.type === "command_execution"
              ) {
                return [`tool:${payload.status}`];
              }
              return item.kind === "text-delta" && item.target === "message"
                ? [`delta:${item.chunk}`]
                : [];
            }),
          };
        }),
      );

      expect(result).toEqual({
        text: "List the files",
        transcript: [
          "text:Looking.\n\n",
          "tool:running",
          "tool:completed",
          "delta:One file: README.md.",
        ],
      });
    },
  );

  it(
    "a client that accepts live text shows a streamed answer no later than one that does not, and ends with the same text",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const input = { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true };
          const plain = yield* follow("threads.thread", input);
          const live = yield* follow("threads.thread", { ...input, acceptLiveText: true });
          yield* plain.waitFor((item) => item.kind === "snapshot");
          yield* live.waitFor((item) => item.kind === "snapshot");

          yield* send(threadId, "Stream a paced answer.");
          const { turn, runId } = yield* nextTurn(threadId);
          yield* invoke("scripted.text-deltas", {
            turn,
            itemId: "paced",
            count: 4,
            intervalMs: 450,
            paragraphChars: 200,
          });
          yield* complete(turn);
          yield* plain.waitFor(runEnded(runId, "completed"));
          yield* live.waitFor(runEnded(runId, "completed"));
          return {
            plain: shownAtStoredEvents(plain.seen),
            live: shownAtStoredEvents(live.seen),
            plainLiveDeltas: plain.seen.filter(({ item }) => item.live === true).length,
            liveOffsets: live.seen.flatMap(({ item }) => (item.live === true ? [item.offset] : [])),
          };
        }),
      );

      expect(result.plainLiveDeltas).toBe(0);
      expect(result.liveOffsets).toEqual([...new Set(result.liveOffsets)]);
      expect(result.plain.map((text) => text.split("\n\n").length - 1)).toEqual([1, 4]);
      expect(result.live.length).toBe(result.plain.length);
      result.plain.forEach((text, index) => {
        expect(result.live[index]!.startsWith(text)).toBe(true);
      });
      expect(result.live.at(-1)).toBe(result.plain.at(-1));
      expect(result.plain.at(-1)).toContain("Paragraph 4.");
    },
  );

  it(
    "says whether a send started, queued or steered a run and which one, and starts the queued one when the run ends",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const started = yield* send(threadId, "List the files");
          const first = yield* nextTurn(threadId);

          const queued = yield* invoke<Sent & { messageId: string }>("threads.send", {
            threadId,
            text: "Then run the tests",
            mode: "queue",
            messageId: "pending-tests",
          });
          expect(
            yield* invoke("threads.checkSend", { threadId, messageId: "pending-tests" }),
          ).toEqual({ messageId: queued.messageId, recorded: true });
          const steered = yield* send(threadId, "Skip hidden files");
          const steer = yield* invoke<{ runId: string; text: string }>("scripted.next-steer", {});

          yield* complete(first.turn);
          const second = yield* nextTurn(threadId);
          yield* complete(second.turn);
          return {
            started: { ...started, isFirst: started.runId === first.runId },
            queued: { ...queued, isSecond: queued.runId === second.runId },
            steered: { ...steered, isFirst: steered.runId === first.runId },
            steer: { text: steer.text, isFirst: steer.runId === first.runId },
            secondText: second.text,
          };
        }),
      );

      expect(result).toEqual({
        started: expect.objectContaining({ delivery: "started", isFirst: true }),
        queued: expect.objectContaining({ delivery: "queued", status: "queued", isSecond: true }),
        steered: expect.objectContaining({ delivery: "steered", isFirst: true }),
        steer: { text: "Skip hidden files", isFirst: true },
        secondText: "Then run the tests",
      });
    },
  );

  it(
    "confirms a lost send by messageId without starting another turn and answers retries as the first send",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          const sendOnce = (text: string) =>
            invoke<Sent & { messageId: string; sequence: number }>("threads.send", {
              threadId,
              text,
              messageId: "message:retried",
            });
          const check = invoke<{ messageId: string; recorded: boolean }>("threads.checkSend", {
            threadId,
            messageId: "message:retried",
          });
          const pending = yield* check;
          expect(pending.recorded).toBe(false);
          const first = yield* sendOnce("List the files");
          expect(pending.messageId).toBe(first.messageId);
          expect(yield* check).toEqual({ messageId: first.messageId, recorded: true });
          expect(
            yield* invoke("threads.checkSend", { threadId, messageId: "message:another" }),
          ).toMatchObject({ recorded: false });
          const turn = yield* nextTurn(threadId);
          const repeated = yield* sendOnce("List the files");
          const changed = yield* refusalOf(sendOnce("List the files again"));
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          const afterRun = yield* sendOnce("List the files");
          const { projection } = yield* invoke<{
            projection: { messages: ReadonlyArray<Payload> };
          }>("threads.get", { threadId });
          const pick = (sent: typeof first) => ({
            messageId: sent.messageId,
            runId: sent.runId,
            delivery: sent.delivery,
            sequence: sent.sequence,
          });
          return {
            first: pick(first),
            repeated: pick(repeated),
            afterRun: pick(afterRun),
            ranFirst: first.runId === turn.runId,
            changed,
            userMessages: projection.messages
              .filter((message) => message.role === "user")
              .map((message) => message.text),
          };
        }),
      );

      expect(result).toEqual({
        first: { ...result.first, delivery: "started" },
        repeated: result.first,
        afterRun: result.first,
        ranFirst: true,
        changed: expect.stringContaining("message:retried was already used for another message"),
        userMessages: ["List the files"],
      });
    },
  );

  it(
    "keeps every existing message when a send names its id, in the same thread or another",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const first = yield* createThread;
          for (const text of ["The first original", "The second original"]) {
            yield* send(first, text);
            yield* complete((yield* nextTurn(first)).turn);
            yield* invoke("threads.wait", { threadId: first, timeoutSeconds: 60 });
          }
          const originals = yield* userMessages(first);
          const ids = originals.map((message) => message.id ?? "");
          yield* sendAndFinish(first, "Rewritten in place", ids[0] ?? "");
          const second = yield* createThread;
          yield* sendAndFinish(second, "Moved here", ids[1] ?? "");
          return {
            originals,
            first: yield* userMessages(first),
            second: (yield* userMessages(second)).map((message) => ({
              text: message.text,
              reused: ids.includes(message.id ?? ""),
            })),
          };
        }),
      );

      expect(result.first.slice(0, 2)).toEqual(result.originals);
      expect(result.first.map((message) => message.text)).toEqual([
        "The first original",
        "The second original",
        "Rewritten in place",
      ]);
      expect(result.second).toEqual([{ text: "Moved here", reused: false }]);
    },
  );

  it(
    "pages a thread's history back from where its snapshot ends, within the page cap, with no item skipped or repeated",
    SLOW,
    async () => {
      interface HistoryItem {
        readonly item: { readonly id: string; readonly type: string; readonly text?: string };
      }
      interface HistoryPage {
        readonly items: ReadonlyArray<HistoryItem>;
        readonly nextCursor: string | null;
        readonly hasMoreHistory: boolean;
      }
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          for (let ordinal = 1; ordinal <= 12; ordinal++) {
            yield* send(threadId, `Turn ${ordinal}`);
            const turn = yield* nextTurn(threadId);
            yield* invoke("scripted.text", {
              turn: turn.turn,
              itemId: `answer-${ordinal}`,
              text: ordinal <= 2 ? longAnswer(ordinal) : `Turn ${ordinal} answer.`,
              completed: true,
            });
            yield* complete(turn.turn);
            yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
          }
          const snapshot = yield* invoke<{
            historyCursor?: string | null;
            projection: { turnItems: ReadonlyArray<HistoryItem["item"]> };
          }>("threads.get", { threadId });
          const history = (cursor?: string) =>
            invoke<HistoryPage>("threads.history", {
              threadId,
              ...(cursor === undefined ? {} : { cursor }),
            });
          const pages: Array<HistoryPage> = [yield* history()];
          yield* invoke("threads.rename", { threadId, title: "History review" });
          if (!snapshot.historyCursor) throw new Error("Expected a snapshot history cursor.");
          const fromSnapshot = yield* history(snapshot.historyCursor);
          const fromCursor = fromSnapshot.nextCursor
            ? yield* history(fromSnapshot.nextCursor)
            : null;
          while (pages.at(-1)?.nextCursor != null && pages.length < 10) {
            pages.push(yield* history(pages.at(-1)?.nextCursor ?? undefined));
          }
          const older = pages.toReversed().flatMap((page) => page.items.map(({ item }) => item));
          const all = [...older, ...snapshot.projection.turnItems];
          const badCursor = yield* refusalOf(invoke("threads.history", { threadId, cursor: "x" }));
          const contents = (page?: HistoryPage | null) => [page?.items, page?.hasMoreHistory];
          expect(contents(fromSnapshot)).toEqual(contents(pages[0]));
          expect(contents(fromCursor)).toEqual(contents(pages[1]));
          return {
            pages: pages.length,
            capped: pages.every(
              (page) => Buffer.byteLength(JSON.stringify(page.items)) <= 256 * 1024 + 1024,
            ),
            last: pages.at(-1)?.hasMoreHistory,
            unique: new Set(all.map((item) => item.id)).size === all.length,
            userTurns: all.flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
            answers: all.flatMap((item) =>
              item.type === "assistant_message" ? [item.text?.split(" answer.")[0]] : [],
            ),
            badCursor,
          };
        }),
      );

      const turns = Array.from({ length: 12 }, (_, index) => index + 1);
      expect(result).toEqual({
        pages: 2,
        capped: true,
        last: false,
        unique: true,
        userTurns: turns.map((turn) => `Turn ${turn}`),
        answers: turns.map((turn) => `Turn ${turn}`),
        badCursor: expect.stringContaining(
          "That cursor is not one threads.thread or threads.history gave",
        ),
      });
    },
  );

  it(
    "changes a thread's model and access mode for its next turn, seen on both streams, refusing a model its agent lacks, a raise above the caller and any thread agent's raise",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("agent-claude.refresh", {});
          const threadId = yield* createThread;
          const other = yield* createThread;
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const thread = yield* watchThread(threadId);
          const shellRow = (seen: (row: ShellThread) => boolean) =>
            shell.waitFor(
              (item) =>
                item.kind === "thread.updated" && item.thread?.id === threadId && seen(item.thread),
            );

          yield* invoke("threads.setModel", {
            threadId,
            modelSelection: { instanceId: "scripted", model: "scripted-model-2" },
          });
          yield* thread.waitFor(event("thread.model-selection-updated"));
          yield* shellRow((row) => row.modelSelection?.model === "scripted-model-2");
          const lowered = yield* invoke<{ newSession: boolean }>("threads.setAccessMode", {
            threadId,
            accessMode: "auto-accept-edits",
          });
          yield* thread.waitFor(event("thread.runtime-mode-updated"));
          yield* shellRow((row) => row.runtimeMode === "auto-accept-edits");

          yield* send(threadId, "Carry on");
          const turn = yield* nextTurn(threadId);
          const asCaller = (id: string, input: object, level: AccessLevel) =>
            refusalOf(
              Effect.flatMap(KernelClient.KernelClient, (client) =>
                client["command.invoke"]({ id, input, caller: { level } }),
              ),
            );
          const refused = {
            unknownAgent: yield* refusalOf(
              invoke("threads.setModel", {
                threadId,
                modelSelection: { instanceId: "nobody", model: "any" },
              }),
            ),
            unknownModel: yield* refusalOf(
              invoke("threads.setModel", {
                threadId,
                modelSelection: { instanceId: "claudeAgent", model: "no-such-model" },
              }),
            ),
            aboveCaller: yield* asCaller(
              "threads.setAccessMode",
              { threadId, accessMode: "full-access" },
              "auto-accept-edits",
            ),
          };
          const mcp = turn.mcp;
          if (mcp === undefined) return yield* Effect.die("No MCP session.");
          const ownAgent = yield* Effect.promise(() => connect(mcp.url, mcp.authorization));
          const byAgents = {
            ownRaise: yield* Effect.promise(() =>
              ownAgent.call("threads_setAccessMode", { threadId, accessMode: "auto" }),
            ),
            otherRaise: yield* Effect.promise(() =>
              ownAgent.call("threads_setAccessMode", {
                threadId: other,
                accessMode: "full-access",
              }),
            ),
            ownLower: (yield* Effect.promise(() =>
              ownAgent.call("threads_setAccessMode", { threadId, accessMode: "approval-required" }),
            )).isError,
          };
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));

          const { threadId: claudeThread } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
            accessMode: "auto-accept-edits",
          });
          const claude = yield* invoke<{ newSession: boolean }>("threads.setAccessMode", {
            threadId: claudeThread,
            accessMode: "approval-required",
          });
          return {
            lowered: lowered.newSession,
            turn: { model: turn.model, accessMode: turn.accessMode },
            refused,
            byAgents,
            claude: claude.newSession,
          };
        }),
      );

      expect(result).toEqual({
        lowered: false,
        turn: { model: "scripted-model-2", accessMode: "auto-accept-edits" },
        refused: {
          unknownAgent:
            "No agent named nobody is available. Turn on the extension that provides it, or choose an agent from threads.providers.",
          unknownModel:
            "Claude Code has no model no-such-model. Choose one of the models threads.providers lists for claudeAgent.",
          aboveCaller: expect.stringMatching(
            /^Raising thread \S+ to full-access needs the full-access level; this caller has auto-accept-edits\.$/,
          ),
        },
        byAgents: {
          ownRaise: {
            text: "threads.setAccessMode failed: A thread's agent cannot raise the access mode of its own thread; the person using Unblock does.",
            isError: true,
          },
          otherRaise: {
            text: expect.stringMatching(/can act only on its own thread, not on /),
            isError: true,
          },
          ownLower: false,
        },
        claude: true,
      });
    },
  );

  it(
    "refuses an access mode change during a run when the agent can't change mode within a session, and leaves the run going",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("scripted.offer-again", { switchesModeInSession: false });
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "Keep working");
          const turn = yield* nextTurn(threadId);
          const during = yield* Effect.result(
            invoke("threads.setAccessMode", { threadId, accessMode: "approval-required" }),
          );
          yield* complete(turn.turn);
          const ended = yield* thread.waitFor(runSettled(turn.runId));
          const after = yield* invoke<{ newSession: boolean }>("threads.setAccessMode", {
            threadId,
            accessMode: "approval-required",
          });
          return {
            during: during._tag === "Failure" ? refusalText(during.failure) : "changed",
            run: ended.item.event?.payload.status,
            sessionDetachedDuringRun: thread.seen.some(
              ({ item, sequence }) =>
                sequence < ended.sequence && event("provider-session.detached")(item),
            ),
            after: after.newSession,
          };
        }).pipe(Effect.ensuring(Effect.orDie(invoke("scripted.offer-again", {})))),
      );

      expect(result).toEqual({
        during: expect.stringContaining("Change it once the run ends."),
        run: "completed",
        sessionDetachedDuringRun: false,
        after: true,
      });
    },
  );

  it(
    "interrupts the running run when no run is named, the thread settles as interrupted, and interrupting it idle does nothing",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const shell = yield* follow("threads.shell", {});
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "List the files");
          const { runId } = yield* nextTurn(threadId);
          const stopped = yield* invoke<{ runId: string | null; status: string }>(
            "threads.interrupt",
            { threadId },
          );
          yield* thread.waitFor(runEnded(runId, "interrupted"));
          const settled = yield* shell.waitFor(threadStatus(threadId, "interrupted"));
          const idle = yield* invoke("threads.interrupt", { threadId });
          return {
            stopped: { ...stopped, isRunning: stopped.runId === runId },
            settled: settled.item.thread?.status,
            idle,
          };
        }),
      );

      expect(result).toEqual({
        stopped: {
          threadId: expect.any(String),
          runId: expect.any(String),
          status: "interrupt_requested",
          isRunning: true,
        },
        settled: "interrupted",
        idle: { threadId: expect.any(String), runId: null, status: "no_active_run" },
      });
    },
  );

  it(
    "waits for a thread until its run ends or asks a person, and says when it is still running",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          const wait = (input: object = {}) =>
            invoke<Waited>("threads.wait", { threadId, ...input });
          const idle = yield* wait();
          yield* send(threadId, "Delete the build folder");
          const { turn, runId } = yield* nextTurn(threadId);
          const peek = yield* wait({ timeoutSeconds: 0 });

          const asking = yield* Effect.forkScoped(wait({ afterSequence: peek.sequence }));
          const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
            turn,
            nativeId: "approve-rm",
          });
          const asked = yield* Fiber.join(asking);
          yield* invoke("threads.respond", { threadId, requestId, decision: "accept" });
          yield* invoke("scripted.next-response", {});
          yield* thread.waitFor(
            event(
              "runtime-request.updated",
              (update) => update.id === requestId && update.status === "resolved",
            ),
          );

          const ending = yield* Effect.forkScoped(wait({ afterSequence: asked.sequence }));
          yield* complete(turn);
          const ended = yield* Fiber.join(ending);
          yield* thread.waitFor(
            event("run.updated", (update) => update.id === runId && update.checkpointId != null),
          );
          const settled = yield* wait({ timeoutSeconds: 0 });
          const unchanged = yield* wait({ afterSequence: settled.sequence, timeoutSeconds: 0 });
          return { runId, requestId, idle, peek, asked, ended, unchanged };
        }),
      );

      const { runId, requestId } = result;
      expect(result).toMatchObject({
        idle: { status: "idle", timedOut: false, runId: null, pendingRequestIds: [] },
        peek: { status: "running", timedOut: true, runId, pendingRequestIds: [] },
        asked: { timedOut: false, runId, pendingRequestIds: [requestId] },
        ended: { status: "completed", timedOut: false, runId, pendingRequestIds: [] },
        unchanged: { status: "completed", timedOut: true, runId },
      });
      expect({
        idle: result.idle.next,
        peek: result.peek.next,
        asked: result.asked.next,
        ended: result.ended.next,
      }).toEqual({
        idle: "The thread has no run to wait for. Start one with threads.send.",
        peek: `Still running. Call threads.wait again with afterSequence ${result.peek.sequence}; don't poll threads.read in between.`,
        asked:
          "It waits for a person: read the request with threads.read, then answer it with threads.respond and an id from pendingRequestIds.",
        ended: "The run is completed. Read what it did with threads.read.",
      });
    },
  );

  it(
    "ends `un run threads.wait` and the kernel's wait on Ctrl-C, and refuses a thread's agent waiting on its own thread",
    SLOW,
    async () => {
      const { threadId, turn, mcp } = await run(
        Effect.gen(function* () {
          const created = yield* createThread;
          yield* send(created, "Take your time");
          return { threadId: created, ...(yield* nextTurn(created)) };
        }),
      );
      if (mcp === undefined) throw new Error("No MCP session.");
      const ownWait = await (
        await connect(mcp.url, mcp.authorization)
      ).call("threads_wait", {
        threadId,
      });

      const started = logged('message="Command started"', "command=threads.wait");
      const waiting = NodeChildProcess.spawn(
        process.execPath,
        [MAIN, "run", "threads.wait", "--input", JSON.stringify({ threadId, timeoutSeconds: 300 })],
        { env: { ...process.env, UNBLOCK_HOME: home }, stdio: ["ignore", "pipe", "inherit"] },
      );
      const exited = new Promise<number | null>((resolve) => waiting.once("close", resolve));
      await started;
      const ended = logged('message="Command ended"', "command=threads.wait");
      waiting.kill("SIGINT");
      const code = await exited;
      const endedLine = await ended;
      await run(complete(turn));

      expect({ ownWait, code, outcome: /outcome=(\S+)/.exec(endedLine)?.[1] }).toEqual({
        ownWait: {
          text: "threads.wait failed: A thread's agent cannot wait on its own thread: its run would not end while it waits. End your turn instead.",
          isError: true,
        },
        code: 130,
        outcome: "interrupted",
      });
    },
  );

  it(
    "resumes a thread after a sequence with only what came after it, from a client and from `un watch`",
    SLOW,
    async () => {
      const { threadId, last } = streamedThread();
      const firstReplayed = await run(
        Effect.flatMap(watchThread(threadId, last - 1), (resumed) => resumed.next),
      );

      const watch = NodeChildProcess.spawn(
        process.execPath,
        [
          MAIN,
          "watch",
          "threads.thread",
          "--after",
          String(last),
          "--input",
          JSON.stringify({ threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true }),
        ],
        { env: { ...process.env, UNBLOCK_HOME: home }, stdio: ["ignore", "pipe", "inherit"] },
      );
      const lines = NodeReadline.createInterface({ input: watch.stdout! });
      const firstLine = new Promise<string>((resolve) => lines.once("line", resolve));
      try {
        await run(
          Effect.gen(function* () {
            yield* send(threadId, "Anything new?");
            yield* complete((yield* nextTurn(threadId)).turn);
          }),
        );
        const printed = JSON.parse(await firstLine) as { sequence: number; item: Item };

        expect({
          replayed: { sequence: firstReplayed.sequence, kind: firstReplayed.item.kind },
          printed: { kind: printed.item.kind, afterLast: printed.sequence > last },
        }).toEqual({
          replayed: { sequence: last, kind: "event" },
          printed: { kind: "event", afterLast: true },
        });
      } finally {
        watch.kill();
      }
    },
  );

  it(
    "keeps every paragraph a watching client was shown when `un stop` stops the kernel mid-answer",
    SLOW,
    async () => {
      const paragraphs = ["Paragraph 1.\n\n", "Paragraph 2.\n\n", "Paragraph 3.\n\n"];
      let threadId: string;
      let stopped: {
        readonly code: number | null;
        readonly stdout: string;
        readonly stderr: string;
      };
      let read: { items: ReadonlyArray<{ type: string; text: string | null }> };
      try {
        threadId = await run(
          Effect.gen(function* () {
            yield* invoke("settings.set", { id: "threads.continueAfterRestart", value: false });
            const created = yield* createThread;
            const live = yield* follow("threads.thread", {
              threadId: created,
              acceptBoundedSnapshot: true,
              acceptTextDeltas: true,
              acceptLiveText: true,
            });
            yield* live.waitFor((item) => item.kind === "snapshot");
            yield* send(created, "Answer at length");
            const { turn } = yield* nextTurn(created);
            let text = "";
            for (const paragraph of paragraphs) {
              text += paragraph;
              yield* invoke("scripted.text", { turn, itemId: "long", text, completed: false });
              const sent = text;
              yield* live.waitFor(() => shownAnswer(live.seen) === sent);
            }
            return created;
          }),
        );
        const exited = new Promise((resolve) => kernel.once("exit", resolve));
        stopped = await unWith({}, ["stop"]);
        await exited;
        await startKernel();
        read = await run(
          Effect.gen(function* () {
            yield* bothActive;
            return yield* invoke<{ items: ReadonlyArray<{ type: string; text: string | null }> }>(
              "threads.read",
              { threadId, maxCharsPerItem: 20_000 },
            );
          }),
        );
      } finally {
        if (kernel.exitCode !== null || kernel.signalCode !== null) await startKernel();
        await run(
          Effect.andThen(
            bothActive,
            Effect.ignore(invoke("settings.reset", { id: "threads.continueAfterRestart" })),
          ),
        );
      }

      expect(stopped.code).toBe(0);
      expect(
        read.items.filter((item) => item.type === "assistant_message").map((item) => item.text),
      ).toEqual([paragraphs.join("")]);
    },
  );

  it("checks the copied-in scripted agent without problems, through the modules threads offers", async () => {
    const checked = await run(
      invoke<{ problems: ReadonlyArray<unknown> }>("extensions.check", { id: "scripted" }),
    );

    expect(checked.problems).toEqual([]);
  });

  it(
    "continues a run a restart cut short while threads.continueAfterRestart is on, and says it stopped when it is off",
    SLOW,
    async () => {
      const cutShort = async (continueAfterRestart: boolean) => {
        const started = await run(
          Effect.gen(function* () {
            yield* invoke("settings.set", {
              id: "threads.continueAfterRestart",
              value: continueAfterRestart,
            });
            const threadId = yield* createThread;
            const thread = yield* watchThread(threadId);
            yield* send(threadId, "Work for a while");
            const turn = yield* nextTurn(threadId);
            yield* thread.waitFor(
              event("provider-turn.updated", (taken) => taken.status === "running"),
            );
            return { threadId, ...turn };
          }),
        );
        await stopKernel();
        await startKernel();
        return run(
          Effect.gen(function* () {
            yield* bothActive;
            const detail = yield* invoke<{
              projection: {
                runs: ReadonlyArray<{ status: string }>;
                turnItems: ReadonlyArray<{ type: string; message?: string }>;
              };
            }>("threads.get", {
              threadId: started.threadId,
            });
            return { started, detail };
          }).pipe(
            Effect.ensuring(
              Effect.ignore(invoke("settings.reset", { id: "threads.continueAfterRestart" })),
            ),
          ),
        );
      };
      const on = await cutShort(true);
      const continued = await run(
        Effect.gen(function* () {
          const turn = yield* nextTurn(on.started.threadId);
          yield* complete(turn.turn);
          return turn;
        }),
      );
      const off = await cutShort(false);
      const stopped = off.detail.projection;

      expect({
        continued: {
          thread: continued.runId.includes(encodeURIComponent(on.started.threadId)),
          text: continued.text.startsWith("Continue where you left off."),
        },
        stopped: {
          run: stopped.runs.map((cut) => cut.status),
          notice: stopped.turnItems.flatMap((item) =>
            item.type === "system_notice" ? [item.message] : [],
          ),
        },
      }).toEqual({
        continued: { thread: true, text: true },
        stopped: {
          run: ["cancelled"],
          notice: ["Cancelled because the server shut down before the provider work completed."],
        },
      });
    },
  );

  it(
    "serves the commands over `un mcp`, records an agent as the author, and refuses a message at read only",
    SLOW,
    async () => {
      const threadId = await run(createThreadIn("auto-accept-edits"));
      const writer = await agent("auto-accept-edits");
      const reader = await agent("read-only");
      try {
        const tools = await writer.tools();
        const modelChoice = async (tool: string) => {
          const schema = await writer.inputSchema(tool);
          const property = schema?.properties?.modelSelection;
          const choice = property?.anyOf?.find((each) => each.type === "object") ?? property;
          return { required: choice?.required, model: choice?.properties?.model?.description };
        };
        const choices = {
          create: await modelChoice("threads_create"),
          send: await modelChoice("threads_send"),
        };
        const noThread = await writer.call("threads_read", {});
        const listed = await reader.call("threads_list", {});
        const refused = await reader.call("threads_send", { threadId, text: "Hello" });
        const submission = { threadId, messageId: "from-agent" };
        const sent = await writer.call("threads_send", { ...submission, text: "From an agent" });
        const receipt = await reader.call("threads_checkSend", submission);
        expect(JSON.parse(receipt.text)).toEqual({
          messageId: JSON.parse(sent.text).messageId,
          recorded: true,
        });
        const written = await run(
          Effect.gen(function* () {
            yield* complete((yield* nextTurn(threadId)).turn);
            const detail = yield* invoke<{ projection: { messages: ReadonlyArray<Payload> } }>(
              "threads.get",
              { threadId },
            );
            return detail.projection.messages.find((message) => message.text === "From an agent");
          }),
        );

        expect({
          tools: tools.filter((name) => name.startsWith("threads_")).toSorted(),
          choices,
          noThread,
          listed: listed.isError,
          refused,
          sent: sent.isError,
          author: { createdBy: written?.createdBy, creationSource: written?.creationSource },
        }).toEqual({
          tools: [
            "threads_branches",
            "threads_browse",
            "threads_cancelQueued",
            "threads_checkDelete",
            "threads_checkSend",
            "threads_clone",
            "threads_cloneCancel",
            "threads_create",
            "threads_delegate",
            "threads_delete",
            "threads_diff",
            "threads_editQueued",
            "threads_find",
            "threads_fork",
            "threads_group",
            "threads_handoff",
            "threads_handoffCancel",
            "threads_handoffOptions",
            "threads_history",
            "threads_interrupt",
            "threads_linkIssue",
            "threads_linkPullRequest",
            "threads_list",
            "threads_listPresets",
            "threads_media",
            "threads_mergeBack",
            "threads_moveQueued",
            "threads_olderSettled",
            "threads_pin",
            "threads_providers",
            "threads_pullRequests",
            "threads_queue",
            "threads_read",
            "threads_removePreset",
            "threads_removeWorktree",
            "threads_rename",
            "threads_reorder",
            "threads_reorderModels",
            "threads_reorderPresets",
            "threads_resetPresets",
            "threads_respond",
            "threads_rollback",
            "threads_savePreset",
            "threads_search",
            "threads_send",
            "threads_setAccessMode",
            "threads_setAutoSettle",
            "threads_setLimitRecovery",
            "threads_setModel",
            "threads_settle",
            "threads_snooze",
            "threads_startQueued",
            "threads_steerQueued",
            "threads_submitOutput",
            "threads_taskCancel",
            "threads_taskStatus",
            "threads_unlinkIssue",
            "threads_unlinkPullRequest",
            "threads_unpin",
            "threads_unsettle",
            "threads_unsnooze",
            "threads_wait",
            "threads_watchPullRequest",
            "threads_worktrees",
          ],
          choices: {
            create: {
              required: ["instanceId", "model"],
              model: "The `slug` of one of that agent's `models` from threads.providers.",
            },
            send: {
              required: ["instanceId", "model"],
              model: "The `slug` of one of that agent's `models` from threads.providers.",
            },
          },
          noThread: {
            text: "threads.read failed: Pass threadId: only a thread's own agent can leave it out.",
            isError: true,
          },
          listed: false,
          refused: {
            text: "threads.send needs the auto-accept-edits level; this caller has read-only.",
            isError: true,
          },
          sent: false,
          author: { createdBy: "agent", creationSource: "mcp" },
        });
      } finally {
        writer.kill();
        reader.kill();
      }
    },
  );

  it(
    "refuses a caller that would start or drive an agent with more access than it has",
    SLOW,
    async () => {
      const { threadId: fullAccess } = streamedThread();
      const writer = await agent("auto-accept-edits");
      const approver = await agent("auto");
      try {
        const create = (accessMode: string) =>
          writer.call("threads_create", {
            folder: folder(),
            modelSelection: { instanceId: "scripted", model: "scripted-model" },
            accessMode,
          });
        const created = await create("auto-accept-edits");
        const tooHigh = await create("full-access");
        const sent = await writer.call("threads_send", { threadId: fullAccess, text: "Hello" });

        const { threadId, turn, runId, mcp } = await run(
          Effect.gen(function* () {
            const approving = yield* createThread;
            yield* send(approving, "Delete the build folder");
            return { threadId: approving, ...(yield* nextTurn(approving)) };
          }),
        );
        if (mcp === undefined) throw new Error("No MCP session.");
        const { requestId } = await run(
          invoke<{ requestId: string }>("scripted.approval", { turn, nativeId: "approve-rm" }),
        );
        const answer = { threadId, requestId, decision: "accept" };
        const byOwnAgent = await (
          await connect(mcp.url, mcp.authorization)
        ).call("threads_respond", answer);
        const byLowerLevel = await approver.call("threads_respond", answer);
        const response = await run(
          Effect.gen(function* () {
            const thread = yield* watchThread(threadId);
            yield* invoke("threads.respond", answer);
            const answered = yield* invoke("scripted.next-response", {});
            yield* complete(turn);
            yield* thread.waitFor(runEnded(runId, "completed"));
            return answered;
          }),
        );

        expect({
          created: created.isError,
          tooHigh,
          sent,
          byOwnAgent,
          byLowerLevel,
          response,
        }).toEqual({
          created: false,
          tooHigh: {
            text: "threads.create failed: Starting a thread at full-access needs the full-access level; this caller has auto-accept-edits.",
            isError: true,
          },
          sent: {
            text: `threads.send failed: Thread ${fullAccess} runs at full-access, so sending to it needs the full-access level; this caller has auto-accept-edits.`,
            isError: true,
          },
          byOwnAgent: {
            text: "threads.respond failed: An agent cannot answer its own thread's requests; the person using Unblock does.",
            isError: true,
          },
          byLowerLevel: {
            text: `threads.respond failed: Thread ${threadId} runs at full-access, so answering its requests needs the full-access level; this caller has auto.`,
            isError: true,
          },
          response: { requestId: expect.any(String), decision: "accept" },
        });
      } finally {
        writer.kill();
        approver.kill();
      }
    },
  );

  it(
    "reads a long thread over MCP within Claude Code's result budget, and says how to read the rest",
    SLOW,
    async () => {
      const RUNS = 24;
      const threadId = await run(
        Effect.gen(function* () {
          const { threadId: created } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: { instanceId: "scripted", model: `scripted-${"m".repeat(400)}` },
            accessMode: "full-access",
            title: "A long title ".repeat(16),
          });
          const thread = yield* watchThread(created);
          for (let ordinal = -RUNS + 5; ordinal <= 4; ordinal++) {
            yield* send(created, ordinal > 0 ? `Turn ${ordinal}` : "A short turn");
            const { turn, runId } = yield* nextTurn(created);
            if (ordinal > 0) {
              yield* invoke("scripted.text", {
                turn,
                itemId: `answer-${ordinal}`,
                text: `${ordinal}`.repeat(14_000),
                completed: true,
              });
            }
            yield* complete(turn);
            yield* thread.waitFor(runEnded(runId, "completed"));
          }
          return created;
        }),
      );
      const reader = await agent("read-only");
      try {
        const read = async (input: object) => {
          const { text } = await reader.call("threads_read", { threadId, ...input });
          return {
            bytes: Buffer.byteLength(text, "utf8"),
            result: JSON.parse(text) as {
              recentRuns: ReadonlyArray<unknown>;
              items: ReadonlyArray<{ text: string | null; textTruncated: boolean }>;
              earlierPosition: number | null;
              note?: string;
            },
          };
        };
        const latest = await read({ limit: 100, maxCharsPerItem: 20_000 });
        const older = await read({
          beforePosition: latest.result.earlierPosition,
          limit: 100,
          maxCharsPerItem: 20_000,
        });
        const allRuns = await read({ runLimit: RUNS, limit: 100, maxCharsPerItem: 20_000 });
        const firstChars = (page: typeof latest) =>
          page.result.items.map((item) => item.text?.slice(0, 6));

        expect({
          withinBudget: [latest, older, allRuns].map((page) => page.bytes <= 30_000),
          latest: firstChars(latest),
          note: latest.result.note,
          older: firstChars(older).slice(-2),
          allRuns: {
            runs: allRuns.result.recentRuns.length < RUNS,
            note: allRuns.result.note,
          },
        }).toEqual({
          withinBudget: [true, true, true],
          latest: ["Turn 4", "444444"],
          note: "Older items: read again with `beforePosition` set to `earlierPosition`.",
          older: ["Turn 3", "333333"],
          allRuns: {
            runs: true,
            note: expect.stringMatching(
              /^Older items: .* The \d+ oldest of the recent runs are left out to fit\.$/,
            ),
          },
        });
      } finally {
        reader.kill();
      }
    },
  );

  it(
    "pages threads.list from where the last page ended, so a thread updated between pages repeats nothing",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const oldest = yield* createThread;
          yield* createThread;
          yield* createThread;
          const first = yield* listPage();
          const thread = yield* watchThread(oldest);
          yield* send(oldest, "Move to the top");
          const turn = yield* nextTurn(oldest);
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          const second = yield* listPage(first.nextCursor ?? undefined);
          const ids = (listed: typeof first) => listed.threads.map((each) => each.threadId);
          return {
            firstHasCursor: first.nextCursor !== null,
            repeated: ids(second).filter((id) => ids(first).includes(id)),
            badCursor: yield* refusalOf(listPage("not a cursor")),
          };
        }),
      );

      expect(result).toEqual({
        firstHasCursor: true,
        repeated: [],
        badCursor: "That cursor is not one threads.list gave.",
      });
    },
  );

  it(
    "keeps each No project conversation in its own folder outside the project list",
    SLOW,
    async () => {
      await run(
        Effect.gen(function* () {
          const list = invoke("projects.list", {});
          const before = yield* list;
          const [first, second] = yield* Effect.all([createIn(null), createIn(null)], {
            concurrency: "unbounded",
          });
          expect(first).toMatchObject({ worktreePath: first.agentFolder, branch: null });
          expect(second.agentFolder).not.toBe(first.agentFolder);
          const sidebar = yield* follow("threads.sidebar", {});
          const { item } = yield* sidebar.next;
          expect(item.rows?.find((row) => row.threadId === first.threadId)).toMatchObject({
            noProject: true,
            worktreePath: first.agentFolder,
          });
          const thread = yield* watchThread(first.threadId);
          for (const text of ["Plan the upload", "Continue the plan"]) {
            yield* send(first.threadId, text);
            const turn = yield* nextTurn(first.threadId);
            expect(turn.cwd).toBe(first.agentFolder);
            yield* complete(turn.turn);
            yield* thread.waitFor(runEnded(turn.runId, "completed"));
          }
          expect(yield* list).toEqual(before);
          expect(yield* refusalOf(createIn(null, { type: "worktree" }))).toMatch(/worktree/i);
          NodeFS.writeFileSync(NodePath.join(first.agentFolder, "notes.txt"), "draft");
          yield* invoke("threads.delete", { threadId: first.threadId });
          expect(read(first.agentFolder, "notes.txt")).toBe("draft");
          expect(read(second.agentFolder, "notes.txt")).toBeNull();
        }),
      );
    },
  );

  it("takes a thread's folder only as an absolute path to a folder, one project however it is spelled", async () => {
    const result = await run(
      Effect.gen(function* () {
        const file = NodePath.join(home, "notes.txt");
        NodeFS.writeFileSync(file, "");
        return {
          relative: yield* refusal("project"),
          missing: yield* refusal(NodePath.join(home, "missing")),
          file: yield* refusal(file),
          projects: new Set([
            yield* projectOf(folder()),
            yield* projectOf(`${folder()}/`),
            yield* projectOf(`${folder()}/../project`),
          ]).size,
        };
      }),
    );

    expect(result).toEqual({
      relative: "The folder must be an absolute path, not project.",
      missing: `There is no folder at ${NodePath.join(home, "missing")}.`,
      file: `${NodePath.join(home, "notes.txt")} is a file, not a folder.`,
      projects: 1,
    });
  });

  it(
    "gives a thread's agent the kernel's MCP server as that thread, and tells it only what is served",
    SLOW,
    async () => {
      const turnOf = (accessMode: string, title: string) =>
        run(
          Effect.gen(function* () {
            const threadId = yield* createThreadIn(accessMode, title);
            yield* send(threadId, "Look around");
            return { threadId, ...(yield* nextTurn(threadId)) };
          }),
        );
      const own = await turnOf("auto-accept-edits", "Own thread");
      const other = await turnOf("full-access", "Other thread");
      const reading = await turnOf("approval-required", "Reading thread");
      if (own.mcp === undefined || reading.mcp === undefined) throw new Error("No MCP session.");

      const agent = await connect(own.mcp.url, own.mcp.authorization);
      const tools = await agent.tools();
      const searching = await connect(own.mcp.url, own.mcp.authorization, {
        "un-tool-exposure": "deferred-proxy",
      });
      const shortTools = await searching.tools();
      const found = await searching.found("list threads");
      const listedViaCall = await searching.call("callTool", {
        name: "threads_list",
        arguments: { limit: 100 },
      });
      const listed = JSON.parse((await agent.call("threads_list", { limit: 100 })).text) as {
        threads: ReadonlyArray<{ threadId: string }>;
      };
      const read = JSON.parse((await agent.call("threads_read", {})).text) as {
        thread: { threadId: string; title: string };
      };
      const sent = JSON.parse(
        (await agent.call("threads_send", { text: "From my own agent", mode: "queue" })).text,
      ) as Sent;
      const personRefused = await run(
        refusalOf(invoke("threads.send", { text: "From nobody's thread" })),
      );
      const elsewhere = await agent.call("threads_send", {
        threadId: other.threadId,
        text: "From another thread's agent",
      });
      const readingAgent = await connect(reading.mcp.url, reading.mcp.authorization);
      const readOnly = await readingAgent.call("threads_send", {
        threadId: reading.threadId,
        text: "Hello",
      });
      const readOnlyViaCall = await readingAgent.call("callTool", {
        name: "threads_send",
        arguments: { threadId: reading.threadId, text: "Hello" },
      });
      const elsewhereViaCall = await agent.call("callTool", {
        name: "threads.send",
        arguments: { threadId: other.threadId, text: "From another thread's agent" },
      });
      const next = await run(
        Effect.gen(function* () {
          yield* complete(own.turn);
          return yield* nextTurn(own.threadId);
        }),
      );
      const interrupted = await run(
        Effect.gen(function* () {
          const thread = yield* watchThread(own.threadId);
          const response = yield* Effect.promise(() => agent.call("threads_interrupt", {}));
          yield* thread.waitFor(runEnded(next.runId, "interrupted"));
          yield* complete(other.turn);
          yield* complete(reading.turn);
          return JSON.parse(response.text) as { runId: string; status: string };
        }),
      );

      const readTools = await run(
        Effect.map(KernelClient.KernelClient, (client) => client["command.list"]()).pipe(
          Effect.flatten,
          Effect.map((all) =>
            all
              .filter((command) => command.access === "read" && command.expose.includes("agent"))
              .map((command) => command.id.replaceAll(".", "_"))
              .toSorted(),
          ),
        ),
      );
      const unserved = [
        "delegate_task",
        "task_status",
        "task_cancel",
        "un_pending_request",
        "schedule_task",
        "orchestrator_capabilities",
        "un_thread_read",
        "un_background_wait",
        "send_to_user",
        "link_pull_request",
        "request_secret",
        "un_feedback",
        "preview_",
        "device_",
        "html_render",
      ];
      expect({
        tools: {
          threads: tools.filter((name) => name.startsWith("threads_")).length,
          search: tools.filter((name) => name === "searchTools" || name === "callTool"),
        },
        shortTools: shortTools.toSorted(),
        found: found.slice(0, 1),
        listedViaCall: listedViaCall.text.includes(own.threadId),
        listed: [own, other, reading].every((turn) =>
          listed.threads.some((thread) => thread.threadId === turn.threadId),
        ),
        read: { threadId: read.thread.threadId, title: read.thread.title },
        sent: { delivery: sent.delivery, isNext: sent.runId === next.runId },
        queued: next.text.endsWith("From my own agent"),
        interrupted: { status: interrupted.status, isNext: interrupted.runId === next.runId },
        personRefused,
        elsewhere,
        readOnly,
        throughCall: { readOnly: readOnlyViaCall, elsewhere: elsewhereViaCall },
        names: own.instructions.includes("The `un` MCP server in this session"),
        delegation: own.instructions.includes("`threads_delegate`"),
        search: own.instructions.includes("`searchTools`"),
        unserved: unserved.filter((name) => own.instructions.includes(name)),
        readOnlyTools: {
          all: own.mcp.readOnlyTools.toSorted(),
          some: ["threads_list", "terminal_read", "threads_send", "terminal_run"].filter((name) =>
            own.mcp?.readOnlyTools.includes(name),
          ),
        },
      }).toEqual({
        tools: { threads: 64, search: [] },
        shortTools: [
          "callTool",
          "mcp-servers_tools",
          "searchTools",
          "threads_create",
          "threads_delegate",
          "threads_read",
          "threads_send",
          "threads_wait",
        ],
        found: ["threads_list"],
        listedViaCall: true,
        listed: true,
        read: { threadId: own.threadId, title: "Own thread" },
        sent: { delivery: "queued", isNext: true },
        queued: true,
        interrupted: { status: "interrupt_requested", isNext: true },
        personRefused: "Pass threadId: only a thread's own agent can leave it out.",
        elsewhere: {
          text: `threads.send failed: The agent of thread ${own.threadId} can act only on its own thread and the tasks it delegated, not on ${other.threadId}.`,
          isError: true,
        },
        readOnly: {
          text: "threads.send needs the auto-accept-edits level; this caller has approval-required. Approvals are not available yet.",
          isError: true,
        },
        throughCall: {
          readOnly: {
            text: "threads.send needs the auto-accept-edits level; this caller has approval-required. Approvals are not available yet.",
            isError: true,
          },
          elsewhere: {
            text: `threads.send failed: The agent of thread ${own.threadId} can act only on its own thread and the tasks it delegated, not on ${other.threadId}.`,
            isError: true,
          },
        },
        names: true,
        delegation: true,
        search: false,
        unserved: [],
        readOnlyTools: { all: readTools, some: ["threads_list", "terminal_read"] },
      });
    },
  );

  it(
    "runs `un` from a thread's shell as that thread's agent only on the kernel that issued its credential, and refuses everything with a credential that kernel doesn't know or no longer accepts",
    SLOW,
    async () => {
      const own = await run(
        Effect.gen(function* () {
          const threadId = yield* createThreadIn("auto-accept-edits", "Shell thread");
          yield* send(threadId, "Run un");
          return { threadId, ...(yield* nextTurn(threadId)) };
        }),
      );
      if (own.mcp === undefined) throw new Error("No MCP session.");
      const agent = await connect(own.mcp.url, own.mcp.authorization);
      const credential = own.environment.UNBLOCK_THREAD_CREDENTIAL ?? "";
      const issuer = own.environment.UNBLOCK_THREAD_SOCKET ?? "";
      const shell = (args: ReadonlyArray<string>, presented = credential, at = home) =>
        unWith(
          { UNBLOCK_HOME: at, UNBLOCK_THREAD_CREDENTIAL: presented, UNBLOCK_THREAD_SOCKET: issuer },
          args,
        );
      const read = await shell(["run", "threads.read"]);
      const stop = await shell(["stop"]);
      const linkCode = await shell(["pair", "--link", "--level", "auto-accept-edits"]);
      const above = await shell([
        "run",
        "threads.respond",
        "--input",
        JSON.stringify({ requestId: "request:none", decision: "accept" }),
      ]);
      const elsewhere = await shell(["run", "threads.list", "--machine", "bot-box"]);
      const garbage = await Promise.all(
        [["run", "threads.list"], ["status"], ["stop"]].map((args) => shell(args, "garbage")),
      );
      const stillRunning = await run(
        invoke<{ threads: ReadonlyArray<unknown> }>("threads.list", {}),
      );
      const other = NodeFS.mkdtempSync(NodePath.join(REPO, ".scratch", "tmp", "other-"));
      await unWith({ UNBLOCK_HOME: other }, ["serve", "--detach"]);
      const otherKernel = await Promise.all([
        shell(["run", "threads.list"], credential, other),
        shell(["run", "threads.read"], credential, other),
      ]);
      await unWith({ UNBLOCK_HOME: other }, ["stop"]);
      NodeFS.rmSync(other, { recursive: true, force: true });
      await run(complete(own.turn));
      await run(invoke("threads.delete", { threadId: own.threadId }));
      const denied = await agent.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      await denied.body?.cancel();
      const deleted = await shell(["run", "threads.list"]);

      expect({
        sameAsMcp: own.mcp.authorization === `Bearer ${credential}`,
        mcpAfterDeletion: denied.status,
        read: { code: read.code, threadId: JSON.parse(read.stdout).thread.threadId },
        stop,
        linkCode,
        above,
        elsewhere,
        garbage,
        stillRunning: stillRunning.threads.length > 0,
        otherKernel: otherKernel.map(({ code, stderr }) => ({ code, stderr })),
        deleted,
      }).toEqual({
        sameAsMcp: true,
        mcpAfterDeletion: 401,
        read: { code: 0, threadId: own.threadId },
        stop: {
          code: 1,
          stdout: "",
          stderr:
            "A thread's agent cannot stop the kernel it runs in; the person using Unblock does, with `un stop`.\n",
        },
        linkCode: {
          code: 1,
          stdout: "",
          stderr: "machines.pair needs the full-access level; this caller has auto-accept-edits.\n",
        },
        above: {
          code: 1,
          stdout: "",
          stderr: "threads.respond needs the auto level; this caller has auto-accept-edits.\n",
        },
        elsewhere: {
          code: 1,
          stdout: "",
          stderr:
            "This shell belongs to a thread, which reaches other machines only through links: run `un run machines.call` instead of --machine or UNBLOCK_MACHINE.\n",
        },
        garbage: Array.from({ length: 3 }, () => ({
          code: 1,
          stdout: "",
          stderr:
            "This shell belongs to a thread whose credential is no longer valid here: its agent session ended, or the thread is gone. Nothing was run.\n",
        })),
        stillRunning: true,
        otherKernel: [
          { code: 0, stderr: "" },
          {
            code: 1,
            stderr:
              "threads.read failed: Pass threadId: only a thread's own agent can leave it out.\n",
          },
        ],
        deleted: {
          code: 1,
          stdout: "",
          stderr:
            "This shell belongs to a thread whose credential is no longer valid here: its agent session ended, or the thread is gone. Nothing was run.\n",
        },
      });
    },
  );

  it(
    "fails a run whose agent's extension is removed, says why, refuses new messages to it, and runs it again once it is back",
    SLOW,
    async () => {
      let result: {
        failure: string | undefined;
        refused: string;
        listsScripted: boolean;
        again: string;
      };
      try {
        result = await run(
          Effect.gen(function* () {
            const threadId = yield* createThread;
            const thread = yield* watchThread(threadId);
            yield* send(threadId, "List the files");
            const { runId } = yield* nextTurn(threadId);

            NodeFS.rmSync(NodePath.join(extensions(), "scripted"), { recursive: true });
            yield* until((all) => !all.has("scripted"));
            const failure = yield* thread.waitFor(
              event("turn-item.updated", (item) => item.type === "error"),
            );
            yield* thread.waitFor(runEnded(runId, "failed"));
            const refused = yield* Effect.flip(send(threadId, "Are you there?"));
            const providers = yield* invoke<ReadonlyArray<{ id: string }>>("threads.providers", {});

            copyScripted();
            yield* bothActive;
            yield* send(threadId, "Back again?");
            const again = yield* nextTurn(threadId);
            yield* complete(again.turn);
            yield* thread.waitFor(runEnded(again.runId, "completed"));
            return {
              failure: failure.item.event?.payload.failure?.message,
              refused: refused._tag === "CommandFailed" ? refused.reason : refused._tag,
              listsScripted: providers.some((provider) => provider.id === "scripted"),
              again: again.text,
            };
          }),
        );
      } finally {
        if (!NodeFS.existsSync(NodePath.join(extensions(), "scripted", "extension.json"))) {
          copyScripted();
          await run(bothActive);
        }
      }

      expect(result).toEqual({
        failure:
          "Scripted agent stopped: the extension scripted that provides it was turned off or removed. Turn it on again, or send the message to another agent.",
        refused:
          "No agent named scripted is available. Turn on the extension that provides it, or choose an agent from threads.providers.",
        listsScripted: false,
        again: `${SERVER_FAILURE_INTERRUPT_NOTE}\n\nUser message:\nBack again?`,
      });
    },
  );

  it(
    "runs a thread in an access mode its agent does not support as approval-required",
    SLOW,
    async () => {
      const accessMode = await run(
        Effect.gen(function* () {
          const threadId = yield* createThreadIn("auto");
          yield* send(threadId, "Look around");
          const turn = yield* nextTurn(threadId);
          yield* complete(turn.turn);
          return turn.accessMode;
        }),
      );

      expect(accessMode).toBe("approval-required");
    },
  );

  it(
    "keeps a running turn when its extension offers the agent again, and refuses new sessions with its reason while it is unavailable",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const running = yield* createThread;
          const idle = yield* createThread;
          const thread = yield* watchThread(running);
          yield* send(running, "List the files");
          const { turn, runId } = yield* nextTurn(running);

          yield* invoke("scripted.offer-again", { unavailable: "It is being rebuilt." });
          const { refused, first } = yield* Effect.gen(function* () {
            const rejected = yield* Effect.flip(send(idle, "Hello"));
            yield* complete(turn);
            const settled = yield* thread.waitFor(runSettled(runId));
            return { refused: rejected, first: settled };
          }).pipe(Effect.ensuring(Effect.ignore(invoke("scripted.offer-again", {}))));
          yield* send(idle, "Hello again");
          const again = yield* nextTurn(idle);
          yield* complete(again.turn);
          return {
            refused: refused._tag === "CommandFailed" ? refused.reason : refused._tag,
            first: first.item.event?.payload.status,
            again: again.text,
          };
        }),
      );

      expect(result).toEqual({
        refused: "Scripted agent is not available: It is being rebuilt.",
        first: "completed",
        again: "Hello again",
      });
    },
  );

  it(
    "keeps the first agent with an id, reports a second one on its extension, and still runs the first once the second is gone",
    SLOW,
    async () => {
      const twin = NodePath.join(extensions(), "scripted-twin");
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          NodeFS.symlinkSync(TWIN, twin, "dir");
          yield* until((all) => all.get("scripted-twin")?.state === "active");
          const listed = yield* invoke<
            ReadonlyArray<{ id: string; name: string; available: boolean; reason?: string }>
          >("threads.providers", {});

          NodeFS.rmSync(twin);
          yield* until((all) => !all.has("scripted-twin"));
          yield* send(threadId, "Still you?");
          const turn = yield* nextTurn(threadId);
          yield* complete(turn.turn);
          return {
            listed: listed
              .filter((agent) => agent.id === "scripted")
              .map(({ name, available, reason }) => ({ name, available, reason })),
            text: turn.text,
          };
        }),
      );

      expect(result).toEqual({
        listed: [
          { name: "Scripted agent", available: true, reason: undefined },
          {
            name: "Scripted agent's twin",
            available: false,
            reason:
              "scripted-twin offers an agent with the id scripted, which scripted already offers, so it is not used.",
          },
        ],
        text: "Still you?",
      });
    },
  );

  it(
    "offers Claude Code while its program runs, withdraws it when the program fails or the extension is off, and offers it again",
    SLOW,
    async () => {
      interface Agent {
        readonly id: string;
        readonly available: boolean;
        readonly reason?: string;
        readonly models?: ReadonlyArray<{ readonly slug: string }>;
      }
      const claude = Effect.map(invoke<ReadonlyArray<Agent>>("threads.providers", {}), (all) =>
        all.find((agent) => agent.id === "claudeAgent"),
      );
      const brief = (agent: Agent | undefined) =>
        agent === undefined ? "none" : agent.available ? "available" : agent.reason;
      const override = NodePath.join(extensions(), "agent-claude");
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("agent-claude.refresh", {});
          const loaded = yield* claude;
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: folder(),
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
            accessMode: "approval-required",
          });
          breakClaude(true);
          const refreshed = yield* invoke<Agent>("agent-claude.refresh", {});
          const refused = yield* Effect.flip(send(threadId, "Hello"));
          const broken = {
            listed: brief(yield* claude),
            send: refused._tag === "CommandFailed" ? refused.reason : refused._tag,
          };
          breakClaude(false);
          yield* invoke("agent-claude.refresh", {});
          const mended = brief(yield* claude);

          NodeFS.symlinkSync(CLAUDE_OFF, override, "dir");
          yield* until((all) => all.get("agent-claude")?.source === "space");
          const off = brief(yield* claude);
          NodeFS.rmSync(override);
          yield* until(
            (all) =>
              all.get("agent-claude")?.source === "builtin" &&
              all.get("agent-claude")?.state === "active",
          );
          yield* invoke("agent-claude.refresh", {});
          return {
            loaded: {
              listed: brief(loaded),
              haiku: loaded?.models?.some((model) => model.slug === "claude-haiku-5-5"),
            },
            refreshed: brief(refreshed),
            broken,
            mended,
            off,
            on: brief(yield* claude),
          };
        }),
      );

      const failing = "claude --version failed with exit code 1: claude is broken";
      expect(result).toEqual({
        loaded: { listed: "available", haiku: true },
        refreshed: failing,
        broken: {
          listed: failing,
          send: `Claude Code is not available: ${failing}`,
        },
        mended: "available",
        off: "none",
        on: "available",
      });
    },
  );

  it(
    "offers a model as soon as the model list names it, also after a list it cannot read",
    SLOW,
    async () => {
      const bundled = BUNDLED_MODEL_MANIFEST.providers!.claudeAgent!;
      const listing = (name: string, updatedAt: string) =>
        JSON.stringify({
          ...BUNDLED_MODEL_MANIFEST,
          updatedAt,
          providers: {
            ...BUNDLED_MODEL_MANIFEST.providers,
            claudeAgent: {
              ...bundled,
              models: [{ slug: name, name, status: "current" }, ...bundled.models],
            },
          },
        });
      const lists: Record<string, string> = {
        "/first": listing("claude-first", "2999-01-01T00:00:00Z"),
        "/broken": "{}",
        "/second": listing("claude-second", "2999-01-02T00:00:00Z"),
      };
      const asked: Array<string | undefined> = [];
      const server = NodeHttp.createServer((request, response) => {
        asked.push(request.url);
        response.end(lists[request.url ?? ""]);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const at = (path: string) =>
        invoke("settings.set", {
          id: "threads.modelListUrl",
          layer: "user",
          value: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
        });
      interface Agent {
        readonly id: string;
        readonly models?: ReadonlyArray<{ readonly slug: string }>;
      }
      const offering = (slug: string) =>
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          const seen = yield* client["stream.subscribe"]({
            id: "threads.providerChanges",
            input: {},
          }).pipe(
            Stream.map(({ item }) =>
              // The stream's Schema decided this shape on the kernel's side.
              (item as ReadonlyArray<Agent>).find((agent) => agent.id === "claudeAgent"),
            ),
            Stream.filter((agent) => agent?.models?.[0]?.slug === slug),
            Stream.runHead,
          );
          return seen._tag;
        });
      try {
        const result = await run(
          Effect.gen(function* () {
            yield* at("/first");
            const first = yield* offering("claude-first");
            yield* at("/broken");
            yield* at("/second");
            const second = yield* offering("claude-second");
            return { first, second };
          }).pipe(
            Effect.ensuring(Effect.orDie(invoke("settings.reset", { id: "threads.modelListUrl" }))),
          ),
        );
        expect(result).toEqual({ first: "Some", second: "Some" });
        expect(asked).toEqual(["/first", "/broken", "/second"]);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );

  it("activates Claude Code at once while its program is still being checked", SLOW, async () => {
    const override = NodePath.join(extensions(), "agent-claude");
    const result = await run(
      Effect.gen(function* () {
        NodeFS.symlinkSync(CLAUDE_OFF, override, "dir");
        yield* until((all) => all.get("agent-claude")?.source === "space");
        const release = holdClaude();
        NodeFS.rmSync(override);
        yield* until(
          (all) =>
            all.get("agent-claude")?.source === "builtin" &&
            all.get("agent-claude")?.state === "active",
        );
        const checking = yield* listedClaude;
        const client = yield* KernelClient.KernelClient;
        const offers = yield* Queue.unbounded<Listed | undefined>();
        yield* client["stream.subscribe"]({ id: "threads.providerChanges", input: {} }).pipe(
          Stream.runForEach(({ item }) =>
            // `threads.providerChanges` declares its item as threads.providers' list.
            Queue.offer(offers, claudeIn(item as ReadonlyArray<Listed>)),
          ),
          Effect.forkScoped,
        );
        const firstOffer = yield* Queue.take(offers);
        release();
        let offered = firstOffer;
        while (offered?.available !== true) offered = yield* Queue.take(offers);
        const checked = yield* listedClaude;
        return {
          checking: checking?.reason,
          firstOffer: firstOffer?.reason,
          offered: offered.available,
          checked: checked?.available,
        };
      }),
    );

    expect(result).toEqual({
      checking: "Checking whether Claude Code can run.",
      firstOffer: "Checking whether Claude Code can run.",
      offered: true,
      checked: true,
    });
  });

  it(
    "offers Codex with the models its program lists, follows the program a person sets, and leaves nothing once the extension is off",
    SLOW,
    async () => {
      interface Agent {
        readonly id: string;
        readonly available: boolean;
        readonly reason?: string;
        readonly models?: ReadonlyArray<{ readonly slug: string }>;
        readonly capabilities?: { readonly turns: { readonly supportsInterrupt: boolean } };
        readonly textGeneration?: boolean;
      }
      const codex = Effect.map(invoke<ReadonlyArray<Agent>>("threads.providers", {}), (all) =>
        all.find((agent) => agent.id === "codex"),
      );
      const brief = (agent: Agent | undefined) =>
        agent === undefined ? "none" : agent.available ? "available" : agent.reason;
      const refreshed = Effect.map(invoke<Agent>("agent-codex.refresh", {}), brief);
      const override = NodePath.join(extensions(), "agent-codex");
      const result = await run(
        Effect.gen(function* () {
          yield* until((all) => all.get("agent-codex")?.state === "active");
          yield* invoke("agent-codex.refresh", {});
          const loaded = yield* codex;

          yield* invoke("settings.set", { id: "agent-codex.program", value: "/nowhere/codex" });
          const missing = yield* refreshed;
          yield* invoke("settings.set", { id: "agent-codex.program", value: "codex" });
          const mended = yield* refreshed;

          NodeFS.symlinkSync(CLAUDE_OFF, override, "dir");
          yield* until((all) => all.get("agent-codex")?.source === "space");
          const off = brief(yield* codex);
          const refusedRefresh = (yield* Effect.flip(invoke("agent-codex.refresh", {})))._tag;
          NodeFS.rmSync(override);
          yield* until(
            (all) =>
              all.get("agent-codex")?.source === "builtin" &&
              all.get("agent-codex")?.state === "active",
          );
          return {
            loaded: {
              listed: brief(loaded),
              models: loaded?.models?.map((model) => model.slug),
              interrupts: loaded?.capabilities?.turns.supportsInterrupt,
              textGeneration: loaded?.textGeneration,
            },
            missing,
            mended,
            off,
            refusedRefresh,
            on: yield* refreshed,
          };
        }),
      );

      expect(result).toEqual({
        loaded: {
          listed: "available",
          models: ["gpt-6-luna"],
          interrupts: true,
          textGeneration: true,
        },
        missing:
          "/nowhere/codex was not found. Set agent-codex.program to the codex program, or clear it to use the one on PATH.",
        mended: "available",
        off: "none",
        refusedRefresh: "CommandNotFound",
        on: "available",
      });
    },
  );
  it(
    "lists each agent's install, sign-in and the subscription limits it last reported",
    SLOW,
    async () => {
      interface Agent {
        readonly id: string;
        readonly installed?: boolean;
        readonly version?: string;
        readonly auth?: { readonly status: string };
        readonly usageLimits?: {
          readonly windows: ReadonlyArray<{ readonly id: string; readonly usedPercent: number }>;
        };
      }
      const listed = Effect.map(invoke<ReadonlyArray<Agent>>("threads.providers", {}), (all) =>
        Object.fromEntries(
          all
            .filter((agent) => ["claudeAgent", "codex", "scripted"].includes(agent.id))
            .map((agent) => [
              agent.id,
              {
                installed: agent.installed,
                version: agent.version,
                auth: agent.auth?.status,
                usage: agent.usageLimits?.windows.map((window) => window.usedPercent),
              },
            ]),
        ),
      );
      const result = await run(
        Effect.gen(function* () {
          yield* invoke("agent-claude.refresh", {});
          yield* invoke("agent-codex.refresh", {});
          const before = yield* listed;
          yield* invoke("scripted.report-usage", { usedPercent: 40 });
          const reported = (yield* listed).scripted;
          yield* invoke("scripted.report-usage", { usedPercent: 55 });
          return { before, reported, updated: (yield* listed).scripted };
        }),
      );

      expect(result).toEqual({
        before: {
          claudeAgent: {
            installed: true,
            version: "2.1.337",
            auth: "authenticated",
            usage: undefined,
          },
          codex: expect.objectContaining({ installed: true }),
          scripted: {
            installed: undefined,
            version: undefined,
            auth: "authenticated",
            usage: undefined,
          },
        },
        reported: { installed: undefined, version: undefined, auth: "authenticated", usage: [40] },
        updated: { installed: undefined, version: undefined, auth: "authenticated", usage: [55] },
      });
    },
  );
});

/** Runs git in a scratch repository the way the user would, with the tests' isolated Git setup. */
const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repository with two committed files, whose post-checkout hook leaves a marker. */
const scratchRepository = (name: string) => {
  const repo = NodePath.join(home, "repos", name);
  const markers = NodePath.join(home, "markers", name);
  NodeFS.mkdirSync(repo, { recursive: true });
  NodeFS.mkdirSync(markers, { recursive: true });
  gitIn(repo, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# readme\n");
  NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "zero\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "first");
  const hook = (hookName: string) =>
    NodeFS.writeFileSync(
      NodePath.join(repo, ".git", "hooks", hookName),
      `#!/bin/sh\ntouch "${markers}/${hookName}"\n`,
      { mode: 0o755 },
    );
  hook("post-checkout");
  return {
    repo,
    hook,
    markers: () => NodeFS.readdirSync(markers).toSorted(),
    state: () => ({
      head: gitIn(repo, "rev-parse", "HEAD"),
      status: gitIn(repo, "status", "--porcelain"),
      branches: gitIn(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
    }),
    checkpointRefs: () =>
      gitIn(repo, "for-each-ref", "--format=%(refname)", "refs/un").split("\n").filter(Boolean),
  };
};

const read = (directory: string, file: string) =>
  NodeFS.existsSync(NodePath.join(directory, file))
    ? NodeFS.readFileSync(NodePath.join(directory, file), "utf8")
    : null;

interface Created {
  readonly threadId: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly agentFolder: string;
  readonly submodules: { readonly status: string; readonly detail: string } | null;
}

const createIn = (repo: string | null, workspace?: object) =>
  invoke<Created>("threads.create", {
    folder: repo,
    modelSelection: { instanceId: "scripted", model: "scripted-model" },
    accessMode: "full-access",
    ...(workspace === undefined ? {} : { workspace }),
  });

/** Runs one turn that writes `files` in the thread's folder, and waits for its checkpoint. */
const turnWriting = (
  thread: Effect.Success<ReturnType<typeof watchThread>>,
  threadId: string,
  ordinal: number,
  files: Readonly<Record<string, string | null>>,
) =>
  Effect.gen(function* () {
    yield* send(threadId, `Turn ${ordinal}`);
    const turn = yield* nextTurn(threadId);
    for (const [path, content] of Object.entries(files)) {
      yield* invoke("scripted.write", { turn: turn.turn, path, content });
    }
    yield* complete(turn.turn);
    const captured = yield* thread.waitFor(
      event(
        "checkpoint.captured",
        (checkpoint) => checkpoint.appRunOrdinal === ordinal && checkpoint.status === "ready",
      ),
    );
    return { ...turn, checkpoint: captured.item.event?.payload };
  });

const refusalText = (error: { readonly _tag: string }) =>
  "reason" in error && typeof error.reason === "string" ? error.reason : error._tag;

const refusalOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), refusalText);

const submoduleFiles = (created: Created) =>
  NodeFS.readdirSync(NodePath.join(created.worktreePath ?? "", "lib"))
    .filter((name) => name !== ".git")
    .toSorted();

const listed = (settled: boolean) =>
  Effect.map(
    invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", {
      ...(settled ? { settled } : {}),
      limit: 100,
    }),
    ({ threads }) => threads.map((thread) => thread.threadId),
  );

const deleteThread = (threadId: string, discardChanges?: boolean) =>
  invoke<{
    checkpointRefsDeleted: number;
    worktree: {
      worktreePath: string;
      branch: string | null;
      removed: boolean;
      kept?: string;
      branchDeleted: boolean;
      branchKept?: string;
      ignoredFiles?: { count: number; paths: ReadonlyArray<string> };
    } | null;
  }>("threads.delete", {
    threadId,
    ...(discardChanges === undefined ? {} : { discardChanges }),
  });

const removedWorktree = (created: Created, ignored: ReadonlyArray<string> = []) => ({
  worktreePath: created.worktreePath,
  branch: created.branch,
  removed: true,
  branchDeleted: true,
  ignoredFiles: { count: ignored.length, paths: ignored },
});

const removeAt = (path: string, discardChanges?: boolean) =>
  invoke("threads.removeWorktree", {
    path,
    ...(discardChanges === undefined ? {} : { discardChanges }),
  });

const titled = (threadId: string, title: string) => (item: Item) =>
  item.kind === "thread.updated" && item.thread?.id === threadId && item.thread.title === title;
const rowTitled = (threadId: string, title: string) => (item: Item) =>
  item.kind === "row.updated" && item.row?.threadId === threadId && item.row.title === title;
const titleSettled = (threadId: string) => (item: Item) =>
  item.kind === "thread.updated" &&
  item.thread?.id === threadId &&
  item.thread.titleRegeneration == null;
const holdTitles = (held: boolean) => invoke("scripted.hold-titles", { held });
const answerTitle = (answer: { readonly title?: string; readonly failure?: string }) =>
  invoke<{ prompt: string }>("scripted.answer-title", answer);
const endTurn = (threadId: string) =>
  Effect.flatMap(nextTurn(threadId), ({ turn }) => complete(turn));

const turnWith = (text: string, outputSchema?: object) =>
  run(
    Effect.gen(function* () {
      const threadId = yield* createThread;
      yield* invoke("threads.send", {
        threadId,
        text,
        ...(outputSchema === undefined ? {} : { outputSchema }),
      });
      return { threadId, ...(yield* nextTurn(threadId)) };
    }),
  );

describe("a message that asks for a result", () => {
  const COUNT = {
    type: "object",
    properties: { count: { type: "integer" } },
    required: ["count"],
    additionalProperties: false,
  };
  interface Output {
    readonly runId: string | null;
    readonly status: string;
    readonly output?: unknown;
    readonly owesOutput?: true;
    readonly next: string;
  }
  it(
    "returns the value its agent submitted to whoever reads the thread, and refuses one that does not match",
    SLOW,
    async () => {
      const asked = await turnWith("Count the files", COUNT);
      const plain = await turnWith("Look around");
      if (asked.mcp === undefined || plain.mcp === undefined) throw new Error("No MCP session.");
      const agent = await connect(asked.mcp.url, asked.mcp.authorization, {
        "un-tool-exposure": "deferred-proxy",
      });
      const otherAgent = await connect(plain.mcp.url, plain.mcp.authorization);
      const shortTools = await agent.tools();
      const found = await agent.found("submit the turn's result");
      const submit = (json: string) =>
        agent.call("callTool", { name: "threads_submitOutput", arguments: { json } });
      const wrong = await submit(JSON.stringify({ count: "three" }));
      const tooLarge = await submit(JSON.stringify({ count: 3, note: "x".repeat(32_000) }));
      const right = await submit(JSON.stringify({ count: 3 }));
      const other = await otherAgent.call("threads_submitOutput", {
        json: JSON.stringify({ count: 3 }),
      });
      const person = await run(refusalOf(invoke("threads.submitOutput", { json: "{}" })));
      const badSchema = await run(
        refusalOf(
          invoke("threads.send", {
            threadId: plain.threadId,
            text: "Count again",
            outputSchema: { type: "object", description: "x".repeat(32_000) },
          }),
        ),
      );
      const ended = await run(
        Effect.gen(function* () {
          yield* complete(asked.turn);
          yield* complete(plain.turn);
          return yield* invoke<Output>("threads.wait", {
            threadId: asked.threadId,
            timeoutSeconds: 60,
          });
        }),
      );
      const readBack = await run(
        invoke<{ recentRuns: ReadonlyArray<{ runId: string; output?: unknown }> }>("threads.read", {
          threadId: asked.threadId,
        }),
      );
      const plainWait = await run(
        invoke<Output>("threads.wait", { threadId: plain.threadId, timeoutSeconds: 60 }),
      );
      const owing = await turnWith("Count the folders", COUNT);
      const unanswered = await run(
        Effect.gen(function* () {
          yield* complete(owing.turn);
          return yield* invoke<Output>("threads.wait", {
            threadId: owing.threadId,
            timeoutSeconds: 60,
          });
        }),
      );

      expect({
        instructions: asked.text.includes("call the `threads_submitOutput` tool once"),
        plainInstructions: plain.text.includes("threads_submitOutput"),
        shortList: shortTools.includes("threads_submitOutput"),
        found: found.includes("threads_submitOutput"),
        wrong: { isError: wrong.isError, says: wrong.text.includes("does not match the schema") },
        tooLarge: tooLarge.text,
        right: JSON.parse(right.text),
        other: other.text,
        person,
        badSchema,
        ended: { status: ended.status, output: ended.output, owesOutput: ended.owesOutput },
        read: readBack.recentRuns.find((each) => each.runId === asked.runId)?.output,
        plainWait: { output: plainWait.output, owesOutput: plainWait.owesOutput },
        unanswered: {
          status: unanswered.status,
          output: unanswered.output,
          owesOutput: unanswered.owesOutput,
          next: unanswered.next,
        },
      }).toEqual({
        instructions: true,
        plainInstructions: false,
        shortList: false,
        found: true,
        wrong: { isError: true, says: true },
        tooLarge:
          "threads.submitOutput failed: The result is 32021 characters, and a run's result can be at most 32000. Write a larger result to a file and return its path.",
        right: { runId: asked.runId },
        other:
          "threads.submitOutput failed: This turn was not asked for a result. Reply in your message instead.",
        person:
          "Only a thread's own agent submits its run's result, from the turn that was asked for it.",
        badSchema: "The output schema is larger than 32000 characters.",
        ended: { status: "completed", output: { count: 3 }, owesOutput: undefined },
        read: { count: 3 },
        plainWait: { output: undefined, owesOutput: undefined },
        unanswered: {
          status: "completed",
          output: undefined,
          owesOutput: true,
          next: "The run ended without submitting the result it was asked for. A later turn can still submit it: send a message asking for it, then wait again.",
        },
      });
    },
  );
});

const STEP = { extension: "scripted", reference: "run-1/review" };
const createAs = (who: string, owner: object) =>
  invoke<{ threadId: string }>("scripted.call", {
    command: "threads.create",
    input: {
      folder: folder(),
      modelSelection: { instanceId: "scripted", model: "scripted-model" },
      accessMode: "auto-accept-edits",
      workspace: { type: "folder" },
      owner,
    },
    who,
    level: "auto-accept-edits",
  });
const listedIds = (input: object) =>
  Effect.map(
    invoke<{ threads: ReadonlyArray<{ threadId: string; owner?: object }> }>("threads.list", {
      limit: 100,
      ...input,
    }),
    ({ threads }) => threads,
  );

describe("a thread that is a step of another extension's run", () => {
  it(
    "stays out of the thread list, is listed by its owner and while it waits for a person, and only an extension's automation or bot makes one",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { threadId } = yield* createAs("bot", STEP);
          const person = yield* refusalOf(
            invoke("threads.create", {
              folder: folder(),
              modelSelection: { instanceId: "scripted", model: "scripted-model" },
              accessMode: "auto-accept-edits",
              owner: STEP,
            }),
          );
          const otherExtension = yield* refusalOf(
            createAs("automation", { extension: "workflows", reference: "run-1/review" }),
          );
          const ghost = yield* refusalOf(
            Effect.flatMap(KernelClient.KernelClient, (client) =>
              client["command.invoke"]({
                id: "threads.create",
                input: {
                  folder: folder(),
                  modelSelection: { instanceId: "scripted", model: "scripted-model" },
                  accessMode: "auto-accept-edits",
                  owner: { extension: "ghost", reference: "run-1" },
                },
                caller: { who: "bot", level: "full-access", extension: "ghost" },
              }),
            ),
          );
          yield* send(threadId, "Review the change");
          const turn = yield* nextTurn(threadId);
          if (turn.mcp === undefined) throw new Error("No MCP session.");
          const agent = yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
          const byAgent = yield* Effect.promise(() =>
            agent.call("threads_create", {
              folder: folder(),
              modelSelection: { instanceId: "scripted", model: "scripted-model" },
              accessMode: "auto-accept-edits",
              owner: STEP,
            }),
          );
          yield* invoke("scripted.approval", { turn: turn.turn, nativeId: "step-approval" });
          const waited = yield* invoke<Waited>("threads.wait", { threadId, timeoutSeconds: 60 });
          const sidebar = yield* follow("threads.sidebar", {});
          const snapshot = yield* sidebar.next;
          const unfiltered = yield* listedIds({});
          const byOwner = yield* listedIds({ owner: { extension: "scripted" } });
          const everyStep = yield* listedIds({ owner: {} });
          const byRun = yield* listedIds({ owner: STEP });
          const otherRun = yield* listedIds({
            owner: { extension: "scripted", reference: "run-2/review" },
          });
          const waiting = yield* listedIds({ waitingForPerson: true });
          const stepRead = yield* invoke<{ thread: { threadId: string; owner?: object } }>(
            "threads.read",
            { threadId },
          );
          yield* invoke("threads.respond", {
            threadId,
            requestId: waited.pendingRequestIds[0],
            decision: "accept",
          });
          yield* complete(turn.turn);
          const ended = yield* invoke<Waited>("threads.wait", { threadId, timeoutSeconds: 60 });
          const waitingAfter = yield* listedIds({ waitingForPerson: true });
          yield* invoke("threads.delete", { threadId });
          const afterDelete = yield* listedIds({ owner: STEP });
          const has = (threads: ReadonlyArray<{ threadId: string }>) =>
            threads.some((thread) => thread.threadId === threadId);
          return {
            person,
            otherExtension,
            ghost,
            byAgent: byAgent.text,
            waitedFor: waited.pendingRequestIds.length,
            inSidebar: (snapshot.item.rows ?? []).some((row) => row.threadId === threadId),
            unfiltered: has(unfiltered),
            byOwner: byOwner.find((thread) => thread.threadId === threadId)?.owner,
            byRun: has(byRun),
            everyStep: has(everyStep),
            otherRun: has(otherRun),
            waiting: has(waiting),
            read: stepRead.thread.owner,
            ended: ended.status,
            waitingAfter: has(waitingAfter),
            afterDelete: has(afterDelete),
          };
        }),
      );

      expect(result).toEqual({
        person:
          "Only an extension running commands as an automation or a bot makes a thread a step of its run; a person, an agent or a linked machine starts a thread of its own.",
        otherExtension:
          "threads.create failed: Extension scripted can make a thread a step only of its own runs: owner.extension must be scripted, not workflows.",
        ghost:
          "Only an extension running commands as an automation or a bot makes a thread a step of its run; a person, an agent or a linked machine starts a thread of its own.",
        byAgent:
          "threads.create failed: Only an extension running commands as an automation or a bot makes a thread a step of its run; a person, an agent or a linked machine starts a thread of its own.",
        waitedFor: 1,
        inSidebar: false,
        unfiltered: false,
        byOwner: STEP,
        byRun: true,
        everyStep: true,
        otherRun: false,
        waiting: true,
        read: STEP,
        ended: "completed",
        waitingAfter: false,
        afterDelete: false,
      });
    },
  );
});

describe("a thread's title", () => {
  it(
    "is its first message until its agent writes one, on the shell, the sidebar, threads.list and threads.read",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* holdTitles(true);
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const sidebar = yield* follow("threads.sidebar", {});
          yield* sidebar.waitFor((item) => item.kind === "snapshot");
          const threadId = yield* createThread;
          yield* send(threadId, "Tidy up the README\n\nand fix the broken links");
          const seed = "Tidy up the README and fix the broken links";
          yield* shell.waitFor(titled(threadId, seed));
          yield* sidebar.waitFor(rowTitled(threadId, seed));
          const { prompt } = yield* answerTitle({ title: "README cleanup" });
          yield* shell.waitFor(titled(threadId, "README cleanup"));
          yield* sidebar.waitFor(rowTitled(threadId, "README cleanup"));
          yield* endTurn(threadId);
          const page = yield* invoke<{
            threads: ReadonlyArray<{ threadId: string; title: string }>;
          }>("threads.list", { limit: 100 });
          const detail = yield* invoke<{ thread: { title: string } }>("threads.read", { threadId });
          return {
            asked: prompt.includes("Tidy up the README"),
            listed: page.threads.find((thread) => thread.threadId === threadId)?.title,
            read: detail.thread.title,
          };
        }).pipe(Effect.ensuring(Effect.ignore(holdTitles(false)))),
      );
      expect(result).toEqual({ asked: true, listed: "README cleanup", read: "README cleanup" });
    },
  );

  it(
    "stays its first message when its agent fails to write one, keeps a name the user gives while one is being written, and is written again on request",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* holdTitles(true);
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const unwritten = yield* createThread;
          yield* send(unwritten, "Count the TODOs");
          yield* shell.waitFor(titled(unwritten, "Count the TODOs"));
          yield* answerTitle({ failure: "usage limit reached" });
          const { item: seed } = yield* shell.waitFor(titleSettled(unwritten));
          yield* endTurn(unwritten);

          const threadId = yield* createThread;
          yield* send(threadId, "Rename the config loader");
          yield* shell.waitFor(titled(threadId, "Rename the config loader"));
          yield* invoke("scripted.held-writes", { count: 1 });
          yield* invoke("threads.rename", { threadId, title: "My loader pass" });
          yield* shell.waitFor(titled(threadId, "My loader pass"));
          yield* answerTitle({ title: "Config loader rename" });
          yield* invoke("threads.rename", { threadId, regenerate: true });
          yield* answerTitle({ failure: "usage limit reached" });
          const { item: kept } = yield* shell.waitFor(
            (item) =>
              item.kind === "thread.updated" &&
              item.thread?.id === threadId &&
              item.thread.lastTitleRegeneration?.status === "failed",
          );
          yield* invoke("threads.rename", { threadId, regenerate: true });
          yield* answerTitle({ title: "Config loader rename" });
          yield* shell.waitFor(titled(threadId, "Config loader rename"));
          const neither = yield* refusalOf(invoke("threads.rename", { threadId }));
          yield* endTurn(threadId);
          return { seed: seed.thread?.title, kept: kept.thread?.title, neither };
        }).pipe(Effect.ensuring(Effect.ignore(holdTitles(false)))),
      );
      expect(result).toEqual({
        seed: "Count the TODOs",
        kept: "My loader pass",
        neither: "Give threads.rename a title, or regenerate true to have an agent write one.",
      });
    },
  );

  it(
    "comes from Claude Code's small model, with no tools, in a folder of its own, and without the thread's credential, when the thread's agent cannot write one",
    SLOW,
    async () => {
      const title = await run(
        Effect.gen(function* () {
          yield* invoke("scripted.offer-again", { textGeneration: false });
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const threadId = yield* createThread;
          yield* send(threadId, "Say hi");
          yield* shell.waitFor(titled(threadId, "Fake Claude title"));
          yield* endTurn(threadId);
          return "Fake Claude title";
        }).pipe(Effect.ensuring(Effect.ignore(invoke("scripted.offer-again", {})))),
      );
      const printed = lastPrint();
      expect({
        title,
        model: printed.args[printed.args.indexOf("--model") + 1],
        tools: printed.args[printed.args.indexOf("--tools") + 1],
        folder: NodePath.basename(printed.cwd),
        credential: printed.env.includes(THREAD_CREDENTIAL_ENV),
      }).toEqual({
        title: "Fake Claude title",
        model: "claude-haiku-5-5",
        tools: "",
        folder: "claude-title",
        credential: false,
      });
    },
  );
});

/** A worktree no thread uses: its thread is deleted while a thread in a folder inside it keeps it, then that one is deleted too. */
const leftoverIn = (repo: string, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const created = yield* createIn(repo);
    const worktree = created.worktreePath ?? "";
    for (const [path, content] of Object.entries(files)) {
      NodeFS.writeFileSync(NodePath.join(worktree, path), content);
    }
    const inside = yield* createIn(worktree, { type: "folder" });
    yield* deleteThread(created.threadId);
    yield* deleteThread(inside.threadId);
    return created;
  });

describe("a thread in a Git repository", () => {
  it(
    "answers a create sent again with its requestId with the thread and worktree it already made, even while making them",
    SLOW,
    async () => {
      const scratch = scratchRepository("create-again");
      const create = (requestId: string, changed: object = {}) =>
        invoke<{ threadId: string; worktreePath: string; branch: string; sequence: number }>(
          "threads.create",
          {
            folder: scratch.repo,
            modelSelection: { instanceId: "scripted", model: "scripted-model" },
            accessMode: "full-access",
            requestId,
            ...changed,
          },
        );
      const result = await run(
        Effect.gen(function* () {
          const together = yield* Effect.all([create("draft-1"), create("draft-1")], {
            concurrency: 2,
          });
          const later = yield* create("draft-1");
          const other = yield* create("draft-2");
          const reused = yield* Effect.forEach(
            [{ folder: null }, { modelSelection: { instanceId: "scripted", model: "another" } }],
            (changed) => refusalOf(create("draft-1", changed)),
          );
          yield* deleteThread(later.threadId);
          const deleted = yield* refusalOf(create("draft-1"));
          return { all: [...together, later], other, reused, deleted };
        }),
      );
      const [made] = result.all;
      const same = ({ threadId, worktreePath, branch, sequence }: NonNullable<typeof made>) => ({
        threadId,
        worktreePath,
        branch,
        sequence,
      });
      expect(result.all.map(same)).toEqual(result.all.map(() => same(made!)));
      expect(result.other.threadId).not.toBe(made?.threadId);
      expect(result.other.worktreePath).not.toBe(made?.worktreePath);
      for (const reused of result.reused) {
        expect(reused).toContain(
          "This requestId already started a thread from different input. Use a new requestId for another thread.",
        );
      }
      expect(result.deleted).toContain("The thread this request started no longer exists.");
    },
  );

  it(
    "works in its own worktree, checkpoints each turn without the repository's hooks, and reads, rolls back and deletes it with its branch and checkpoints",
    SLOW,
    async () => {
      const scratch = scratchRepository("worktree");
      const before = scratch.state();
      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const worktree = created.worktreePath ?? "";
          const hooksAtCreation = scratch.markers();
          for (const hookName of ["reference-transaction", "post-index-change", "post-commit"]) {
            scratch.hook(hookName);
          }
          const thread = yield* watchThread(created.threadId);
          const first = yield* turnWriting(thread, created.threadId, 1, {
            "notes.txt": "one\n",
            "app.txt": "first turn\n",
          });
          const firstDiff = yield* invoke<{ diff: string }>("threads.diff", {
            threadId: created.threadId,
            turn: 1,
          });
          const afterFirst = {
            cwd: first.cwd,
            refs: scratch.checkpointRefs().length,
            files: (first.checkpoint?.files ?? []).map((file) => file.path).toSorted(),
            diff: ["notes.txt", "app.txt"].filter((file) => firstDiff.diff.includes(`b/${file}`)),
            // The worktree's creation may still be refreshing its index, a user operation whose hooks run.
            hooks: scratch.markers().filter((marker) => marker !== "post-index-change"),
            main: scratch.state(),
          };

          const second = yield* turnWriting(thread, created.threadId, 2, {
            "notes.txt": "two\n",
            "added.txt": "added in the second turn\n",
          });
          const sinceStart = yield* invoke<{ diff: string }>("threads.diff", {
            threadId: created.threadId,
          });
          yield* invoke("threads.rollback", { threadId: created.threadId, turn: 1 });
          yield* thread.waitFor(runEnded(second.runId, "rolled_back"));
          const rolledBack = {
            notes: read(worktree, "notes.txt"),
            app: read(worktree, "app.txt"),
            added: read(worktree, "added.txt"),
            readme: read(worktree, "README.md"),
          };

          const inFolder = yield* createIn(scratch.repo, { type: "folder" });
          const folderRollback = yield* refusalOf(
            invoke("threads.rollback", { threadId: inFolder.threadId, turn: 0 }),
          );
          const keepsChanges = yield* refusalOf(deleteThread(created.threadId));
          const removed = yield* deleteThread(created.threadId, true);
          return {
            hooksAtRemoval: scratch.markers().filter((marker) => marker !== "post-index-change"),
            created,
            hooksAtCreation,
            afterFirst,
            sinceStart: ["notes.txt", "app.txt", "added.txt"].filter((file) =>
              sinceStart.diff.includes(`b/${file}`),
            ),
            rolledBack,
            inFolder: { worktreePath: inFolder.worktreePath, branch: inFolder.branch },
            folderRollback,
            keepsChanges,
            removed,
          };
        }),
      );

      const worktreesFolder = NodePath.join(
        home,
        "spaces",
        "default",
        "data",
        "threads",
        "worktrees",
      );
      expect({
        ...result,
        created: {
          ...result.created,
          threadId: undefined,
          inWorktreesFolder: result.created.worktreePath?.startsWith(`${worktreesFolder}/`),
        },
        afterFirst: {
          ...result.afterFirst,
          cwd: result.afterFirst.cwd === result.created.worktreePath,
        },
        worktreeGone: NodeFS.existsSync(result.created.worktreePath ?? ""),
        afterRemoval: {
          main: scratch.state(),
          refs: scratch.checkpointRefs(),
          worktrees: gitIn(scratch.repo, "worktree", "list", "--porcelain")
            .split("\n")
            .filter((line) => line.startsWith("worktree ")).length,
        },
      }).toEqual({
        created: {
          threadId: undefined,
          sequence: expect.any(Number),
          worktreePath: expect.any(String),
          branch: expect.stringMatching(/^un\/[0-9a-f]{8}$/),
          agentFolder: result.created.worktreePath,
          submodules: null,
          inWorktreesFolder: true,
        },
        hooksAtCreation: ["post-checkout"],
        afterFirst: {
          cwd: true,
          refs: 2,
          files: ["app.txt", "notes.txt"],
          diff: ["notes.txt", "app.txt"],
          hooks: ["post-checkout"],
          main: {
            ...before,
            branches: [...before.branches.split("\n"), result.created.branch].toSorted().join("\n"),
          },
        },
        sinceStart: ["notes.txt", "app.txt", "added.txt"],
        rolledBack: { notes: "one\n", app: "first turn\n", added: null, readme: "# readme\n" },
        inFolder: { worktreePath: null, branch: null },
        folderRollback: expect.stringMatching(
          /^Thread thread:[0-9a-f-]+ works in its project folder, not in a worktree Unblock made for it, so its files cannot be rolled back\.$/,
        ),
        keepsChanges: expect.stringContaining("uncommitted changes"),
        removed: {
          threadId: result.created.threadId,
          sequence: expect.any(Number),
          checkpointRefsDeleted: 3,
          worktree: {
            worktreePath: result.created.worktreePath,
            branch: result.created.branch,
            removed: true,
            branchDeleted: true,
            ignoredFiles: { count: 0, paths: [] },
          },
        },
        worktreeGone: false,
        hooksAtRemoval: ["post-checkout"],
        afterRemoval: { main: before, refs: [], worktrees: 1 },
      });
    },
  );

  it(
    "keeps its threads, their history and worktrees across a restart, resumes a watch after it, and makes a worktree deleted by hand again",
    SLOW,
    async () => {
      const { threadId: streamedId } = streamedThread();
      const scratch = scratchRepository("restart");
      const { before, created } = await run(
        Effect.gen(function* () {
          const all = yield* watchThread(streamedId);
          const sequence = (yield* all.next).sequence;
          const made = yield* createIn(scratch.repo);
          const thread = yield* watchThread(made.threadId);
          yield* turnWriting(thread, made.threadId, 1, { "notes.txt": "one\n" });
          return { before: sequence, created: made };
        }),
      );
      await stopKernel();
      await startKernel();
      const worktree = created.worktreePath ?? "";
      NodeFS.rmSync(worktree, { recursive: true, force: true });

      const result = await run(
        Effect.gen(function* () {
          yield* bothActive;
          const kept = yield* invoke<{ threads: ReadonlyArray<{ threadId: string }> }>(
            "threads.list",
            { limit: 100 },
          );
          const streamedDetail = yield* invoke<{
            projection: { messages: ReadonlyArray<Payload> };
          }>("threads.get", { threadId: streamedId });
          const resumed = yield* watchThread(streamedId, before);
          yield* send(streamedId, "Still there?");
          const firstAfter = yield* resumed.next;
          yield* complete((yield* nextTurn(streamedId)).turn);

          const detail = yield* invoke<{
            projection: { thread: { worktreePath: string | null; branch: string | null } };
          }>("threads.get", { threadId: created.threadId });
          yield* send(created.threadId, "Still there?");
          const turn = yield* nextTurn(created.threadId);
          const recreated = {
            cwd: turn.cwd === worktree,
            exists: NodeFS.existsSync(NodePath.join(worktree, "README.md")),
            branch: gitIn(worktree, "branch", "--show-current"),
          };
          yield* complete(turn.turn);
          const { worktreePath, branch } = detail.projection.thread;
          return {
            listed: kept.threads.some((thread) => thread.threadId === streamedId),
            messages: streamedDetail.projection.messages.map((message) => message.text),
            firstAfter: firstAfter.item.kind,
            thread: { worktreePath, branch },
            recreated,
          };
        }),
      );

      expect(result).toEqual({
        listed: true,
        messages: ["List the files", "Looking.\n\nOne file: README.md.", "Anything new?"],
        firstAfter: "event",
        thread: { worktreePath: created.worktreePath, branch: created.branch },
        recreated: { cwd: true, exists: true, branch: created.branch },
      });
    },
  );

  it(
    "forgets only its own missing worktree, never another worktree of the repository whose folder is away",
    SLOW,
    async () => {
      const scratch = scratchRepository("forget");
      const plain = NodePath.join(home, "repos", "forget-plain");
      const away = NodePath.join(home, "repos", "forget-plain-away");
      gitIn(scratch.repo, "worktree", "add", "-q", "-b", "plain", plain);
      NodeFS.writeFileSync(NodePath.join(plain, "app.txt"), "staged in the plain worktree\n");
      gitIn(plain, "add", "app.txt");
      NodeFS.renameSync(plain, away);
      const plainRecord = () =>
        NodeFS.existsSync(NodePath.join(scratch.repo, ".git", "worktrees", "forget-plain"));

      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const worktree = created.worktreePath ?? "";
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });

          NodeFS.rmSync(worktree, { recursive: true, force: true });
          const second = yield* turnWriting(thread, created.threadId, 2, { "notes.txt": "two\n" });
          const afterRestore = plainRecord();

          NodeFS.rmSync(worktree, { recursive: true, force: true });
          yield* invoke("threads.rollback", { threadId: created.threadId, turn: 1 });
          yield* thread.waitFor(runEnded(second.runId, "rolled_back"));
          const afterRollback = { plain: plainRecord(), notes: read(worktree, "notes.txt") };

          NodeFS.rmSync(worktree, { recursive: true, force: true });
          yield* deleteThread(created.threadId);
          return { afterRestore, afterRollback, afterRemoval: plainRecord() };
        }),
      );
      NodeFS.renameSync(away, plain);

      expect({
        ...result,
        plain: gitIn(plain, "status", "--porcelain"),
        worktrees: gitIn(scratch.repo, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
      }).toEqual({
        afterRestore: true,
        afterRollback: { plain: true, notes: "one\n" },
        afterRemoval: true,
        plain: "M  app.txt",
        worktrees: 2,
      });
    },
  );

  it(
    "starts the agent of a thread on a tracked subfolder in that folder of its worktree, keeps the whole worktree in its diff and after its worktree is made again, and refuses an untracked subfolder",
    SLOW,
    async () => {
      const scratch = scratchRepository("subfolder");
      const app = NodePath.join(scratch.repo, "packages", "app");
      NodeFS.mkdirSync(app, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(app, "index.txt"), "app\n");
      gitIn(scratch.repo, "add", "packages");
      gitIn(scratch.repo, "commit", "-q", "-m", "a package");
      const untracked = NodePath.join(scratch.repo, "drafts");
      NodeFS.mkdirSync(untracked);
      NodeFS.writeFileSync(NodePath.join(untracked, "draft.txt"), "not committed\n");

      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(app);
          const worktree = created.worktreePath ?? "";
          const thread = yield* watchThread(created.threadId);
          yield* send(created.threadId, "Turn 1");
          const first = yield* nextTurn(created.threadId);
          yield* invoke("scripted.write", { turn: first.turn, path: "local.txt", content: "in\n" });
          NodeFS.writeFileSync(NodePath.join(worktree, "root.txt"), "outside the package\n");
          yield* complete(first.turn);
          yield* thread.waitFor(
            event("checkpoint.captured", (checkpoint) => checkpoint.appRunOrdinal === 1),
          );
          const diff = yield* invoke<{ diff: string }>("threads.diff", {
            threadId: created.threadId,
          });
          const readBack = yield* invoke<{
            thread: { worktreePath: string; agentFolder: string };
          }>("threads.read", { threadId: created.threadId });
          const detail = yield* invoke<{ agentFolder: string }>("threads.get", {
            threadId: created.threadId,
          });
          NodeFS.rmSync(worktree, { recursive: true, force: true });
          yield* send(created.threadId, "Turn 2");
          const second = yield* nextTurn(created.threadId);
          yield* complete(second.turn);
          return {
            created,
            firstCwd: first.cwd,
            firstRoots: first.extraRoots,
            diff: ["root.txt", "packages/app/local.txt"].filter((file) =>
              diff.diff.includes(`b/${file}`),
            ),
            read: readBack.thread,
            detail: detail.agentFolder,
            afterRestore: {
              cwd: second.cwd,
              roots: second.extraRoots,
              index: read(second.cwd ?? "", "index.txt"),
            },
            untracked: yield* refusal(untracked),
          };
        }),
      );

      const worktree = result.created.worktreePath ?? "";
      const agentFolder = NodePath.join(worktree, "packages", "app");
      expect(result).toEqual({
        created: expect.objectContaining({ agentFolder }),
        firstCwd: agentFolder,
        firstRoots: [worktree],
        diff: ["root.txt", "packages/app/local.txt"],
        read: expect.objectContaining({ worktreePath: worktree, agentFolder }),
        detail: agentFolder,
        afterRestore: { cwd: agentFolder, roots: [worktree], index: "app\n" },
        untracked: `${untracked} is not tracked in main of the Git repository at ${scratch.repo}, so a worktree would not have it. Commit the folder first, start the thread on ${scratch.repo}, or pass workspace {"type":"folder"} to work in ${untracked} itself.`,
      });
    },
  );

  it(
    "checks out submodules recursively by default, leaves the repository alone when disabled, and deletes such a worktree unless a submodule holds work",
    SLOW,
    async () => {
      const library = scratchRepository("submodule-library");
      const upstream = scratchRepository("submodules-upstream");
      gitIn(
        upstream.repo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        library.repo,
        "lib",
      );
      gitIn(upstream.repo, "commit", "-q", "-m", "a submodule");
      const repo = NodePath.join(home, "repos", "submodules");
      gitIn(home, "clone", "-q", upstream.repo, repo);
      const recordsSubmodules = () =>
        NodeFS.readFileSync(NodePath.join(repo, ".git", "config"), "utf8").includes("[submodule");
      const fresh = recordsSubmodules();

      const result = await run(
        Effect.gen(function* () {
          const initial = yield* invoke("settings.get", { id: "threads.worktreeSubmodules" });
          expect(initial).toMatchObject({ value: "recursive" });
          yield* invoke("settings.set", { id: "threads.worktreeSubmodules", value: "none" });
          const off = yield* createIn(repo);
          const afterOff = recordsSubmodules();
          yield* invoke("settings.reset", { id: "threads.worktreeSubmodules" });
          const [on, holding] = yield* Effect.all([createIn(repo), createIn(repo)]).pipe(
            Effect.ensuring(
              invoke("settings.reset", { id: "threads.worktreeSubmodules" }).pipe(Effect.orDie),
            ),
          );
          const afterOn = recordsSubmodules();
          const files = { disabled: submoduleFiles(off), byDefault: submoduleFiles(on) };
          const removed = yield* deleteThread(on.threadId);
          const holdingLib = NodePath.join(holding.worktreePath ?? "", "lib");
          gitIn(holdingLib, "commit", "-q", "--allow-empty", "-m", "pushed nowhere");
          const unpushed = yield* refusalOf(deleteThread(holding.threadId));
          return { off, on, holding, afterOff, afterOn, files, removed, unpushed };
        }),
      );

      expect({
        fresh,
        afterOff: result.afterOff,
        afterOn: result.afterOn,
        submodules: [result.off.submodules?.status, result.on.submodules?.status],
        files: result.files,
        removed: result.removed.worktree?.branchDeleted,
        onGone: NodeFS.existsSync(result.on.worktreePath ?? ""),
        unpushed: result.unpushed,
        holdingKept: NodeFS.existsSync(result.holding.worktreePath ?? ""),
      }).toEqual({
        fresh: false,
        afterOff: false,
        afterOn: true,
        submodules: ["off", "initialized"],
        files: { disabled: [], byDefault: ["README.md", "app.txt"] },
        removed: true,
        onGone: false,
        unpushed: `This would erase 1 commit in ${result.holding.branch}/lib. Save a copy first.`,
        holdingKept: true,
      });
    },
  );

  it(
    "refuses to roll back a thread while a run works in its worktree, refuses to delete it for its changes before stopping the run, and never lets a thread's own agent roll back, delete or remove a worktree by path",
    SLOW,
    async () => {
      const scratch = scratchRepository("busy");
      const result = await run(
        Effect.gen(function* () {
          const left = yield* leftoverIn(scratch.repo, { "work.txt": "not committed\n" });
          const leftWorktree = left.worktreePath ?? "";
          const created = yield* createIn(scratch.repo);
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });
          yield* send(created.threadId, "Turn 2");
          const turn = yield* nextTurn(created.threadId);
          yield* invoke("scripted.write", { turn: turn.turn, path: "notes.txt", content: "two\n" });
          const rollback = yield* refusalOf(
            invoke("threads.rollback", { threadId: created.threadId, turn: 1 }),
          );
          const removal = yield* refusalOf(deleteThread(created.threadId));
          if (turn.mcp === undefined) throw new Error("No MCP session.");
          const { url, authorization } = turn.mcp;
          const agent = yield* Effect.promise(() => connect(url, authorization));
          const byOwnAgent = {
            rollback: yield* Effect.promise(() =>
              agent.call("threads_rollback", { threadId: created.threadId, turn: 1 }),
            ),
            removal: yield* Effect.promise(() =>
              agent.call("threads_delete", { threadId: created.threadId, discardChanges: true }),
            ),
            byPath: yield* Effect.promise(() =>
              agent.call("threads_removeWorktree", { path: leftWorktree, discardChanges: true }),
            ),
          };
          const notes = read(created.worktreePath ?? "", "notes.txt");
          const leftWork = read(leftWorktree, "work.txt");
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          return {
            threadId: created.threadId,
            branch: created.branch,
            rollback,
            removal,
            byOwnAgent,
            notes,
            leftWork,
          };
        }),
      );

      const { threadId, branch } = result;
      expect(result).toEqual({
        threadId,
        branch,
        rollback: `Thread ${threadId} has a run that has not finished. Stop it before rolling it back.`,
        removal: `The worktree for ${branch} has uncommitted changes. Commit them or move them out of the worktree first.`,
        byOwnAgent: {
          rollback: {
            text: "threads.rollback failed: A thread's agent cannot roll back its own thread; the person using Unblock does.",
            isError: true,
          },
          removal: {
            text: "threads.delete failed: A thread's agent cannot delete its own thread; the person using Unblock does.",
            isError: true,
          },
          byPath: {
            text: "threads.removeWorktree failed: A thread's agent cannot remove a worktree by its path; the person using Unblock does.",
            isError: true,
          },
        },
        notes: "two\n",
        leftWork: "not committed\n",
      });
    },
  );

  it(
    "keeps what a rollback replaced and puts it back, and keeps a worktree whose commits are on no branch until told to discard them",
    SLOW,
    async () => {
      const scratch = scratchRepository("undo");
      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const worktree = created.worktreePath ?? "";
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });
          const second = yield* turnWriting(thread, created.threadId, 2, { "notes.txt": "two\n" });
          NodeFS.writeFileSync(NodePath.join(worktree, "notes.txt"), "edited by hand\n");
          NodeFS.writeFileSync(NodePath.join(worktree, "late.txt"), "after the last turn\n");

          const rolledBack = yield* invoke<{ beforeRollback: string }>("threads.rollback", {
            threadId: created.threadId,
            turn: 1,
          });
          yield* thread.waitFor(runEnded(second.runId, "rolled_back"));
          const afterRollback = {
            notes: read(worktree, "notes.txt"),
            late: read(worktree, "late.txt"),
            kept: scratch.checkpointRefs().includes(rolledBack.beforeRollback),
          };
          const restored = yield* invoke<{ beforeRollback: string }>("threads.rollback", {
            threadId: created.threadId,
            turn: "beforeRollback",
          });
          const afterRestore = {
            notes: read(worktree, "notes.txt"),
            late: read(worktree, "late.txt"),
            sameRef: restored.beforeRollback === rolledBack.beforeRollback,
          };

          gitIn(worktree, "checkout", "-q", "--detach");
          gitIn(worktree, "add", "-A");
          gitIn(worktree, "commit", "-q", "-m", "on no branch");
          const detached = yield* refusalOf(deleteThread(created.threadId));
          const removed = yield* deleteThread(created.threadId, true);
          return {
            branch: created.branch,
            afterRollback,
            afterRestore,
            detached,
            removed: removed.checkpointRefsDeleted,
          };
        }),
      );

      expect({ ...result, refs: scratch.checkpointRefs() }).toEqual({
        branch: result.branch,
        afterRollback: { notes: "one\n", late: null, kept: true },
        afterRestore: { notes: "edited by hand\n", late: "after the last turn\n", sameRef: true },
        detached: `This would erase 1 commit in ${result.branch}. Save a copy first.`,
        removed: 3,
        refs: [],
      });
    },
  );

  it(
    "rewinds only the conversation when told to keep files, in a worktree and in a project folder, and refuses that to the thread's own agent",
    SLOW,
    async () => {
      const scratch = scratchRepository("keep-files");
      const result = await run(
        Effect.gen(function* () {
          const worktreeThread = yield* createIn(scratch.repo);
          const worktree = worktreeThread.worktreePath ?? "";
          const watchedWorktree = yield* watchThread(worktreeThread.threadId);
          yield* turnWriting(watchedWorktree, worktreeThread.threadId, 1, {
            "notes.txt": "turn one\n",
          });
          const worktreeSecond = yield* turnWriting(watchedWorktree, worktreeThread.threadId, 2, {
            "notes.txt": "turn two\n",
            "kept.txt": "keep me\n",
          });

          const cliRaw = NodeChildProcess.execFileSync(
            process.execPath,
            [
              MAIN,
              "run",
              "threads.rollback",
              "--input",
              JSON.stringify({
                threadId: worktreeThread.threadId,
                turn: 1,
                restoreFiles: false,
              }),
            ],
            { env: { ...process.env, UNBLOCK_HOME: home }, encoding: "utf8" },
          );
          const cliRollback = JSON.parse(cliRaw) as {
            sequence?: number;
            beforeRollback: string;
          };
          yield* watchedWorktree.waitFor(runEnded(worktreeSecond.runId, "rolled_back"));

          const invalidBeforeRollback = yield* refusalOf(
            invoke("threads.rollback", {
              threadId: worktreeThread.threadId,
              turn: "beforeRollback",
              restoreFiles: false,
            }),
          );

          const folderThread = yield* createIn(scratch.repo, { type: "folder" });
          const watchedFolder = yield* watchThread(folderThread.threadId);
          yield* turnWriting(watchedFolder, folderThread.threadId, 1, {
            "folder.txt": "from folder\n",
          });
          const folderRestoreFilesRefused = yield* refusalOf(
            invoke("threads.rollback", {
              threadId: folderThread.threadId,
              turn: 0,
            }),
          );

          yield* send(folderThread.threadId, "Check MCP refusal");
          const activeTurn = yield* nextTurn(folderThread.threadId);
          if (activeTurn.mcp === undefined) throw new Error("No MCP session.");
          const agent = yield* Effect.promise(() =>
            connect(activeTurn.mcp!.url, activeTurn.mcp!.authorization),
          );
          const ownAgentKeepFiles = yield* Effect.promise(() =>
            agent.call("threads_rollback", {
              threadId: folderThread.threadId,
              turn: 0,
              restoreFiles: false,
            }),
          );
          yield* complete(activeTurn.turn);
          yield* watchedFolder.waitFor(runEnded(activeTurn.runId, "completed"));

          const folderKeepFiles = yield* invoke<{ sequence?: number; beforeRollback: string }>(
            "threads.rollback",
            {
              threadId: folderThread.threadId,
              turn: 1,
              restoreFiles: false,
            },
          );
          yield* watchedFolder.waitFor(runEnded(activeTurn.runId, "rolled_back"));

          const worktreeAfter = {
            notes: read(worktree, "notes.txt"),
            kept: read(worktree, "kept.txt"),
            beforeRollback: cliRollback.beforeRollback,
            hasSequence: typeof cliRollback.sequence === "number",
          };
          const folderAfter = {
            file: read(scratch.repo, "folder.txt"),
            beforeRollback: folderKeepFiles.beforeRollback,
            hasSequence: typeof folderKeepFiles.sequence === "number",
          };

          yield* deleteThread(worktreeThread.threadId, true);
          yield* deleteThread(folderThread.threadId, true);
          return {
            worktreeAfter,
            invalidBeforeRollback,
            folderRestoreFilesRefused,
            ownAgentKeepFiles,
            folderAfter,
            folderThreadId: folderThread.threadId,
          };
        }),
      );

      expect(result).toEqual({
        folderThreadId: result.folderThreadId,
        worktreeAfter: {
          notes: "turn two\n",
          kept: "keep me\n",
          beforeRollback: "",
          hasSequence: true,
        },
        invalidBeforeRollback:
          "turn beforeRollback only restores files and cannot be used with restoreFiles set to false.",
        folderRestoreFilesRefused: `Thread ${result.folderThreadId} works in its project folder, not in a worktree Unblock made for it, so its files cannot be rolled back.`,
        ownAgentKeepFiles: {
          text: "threads.rollback failed: A thread's agent cannot roll back its own thread; the person using Unblock does.",
          isError: true,
        },
        folderAfter: {
          file: "from folder\n",
          beforeRollback: "",
          hasSequence: true,
        },
      });
    },
  );

  it(
    "lists a repository's branches current and default first, then the most recently committed, and browses a folder's subfolders with the projects already used",
    SLOW,
    async () => {
      const { repo } = scratchRepository("pickers");
      const commitOn = (branch: string, date: string) => {
        gitIn(repo, "checkout", "-q", "-b", branch, "main");
        NodeChildProcess.execFileSync("git", ["commit", "-q", "--allow-empty", "-m", branch], {
          cwd: repo,
          env: { ...process.env, GIT_COMMITTER_DATE: date },
        });
      };
      gitIn(repo, "branch", "-M", "main");
      commitOn("older", "2020-01-01T00:00:00Z");
      commitOn("newer", "2030-01-01T00:00:00Z");
      gitIn(repo, "update-ref", "refs/remotes/origin/main", "main");
      gitIn(repo, "update-ref", "refs/remotes/origin/topic", "older");
      gitIn(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      const tree = NodePath.join(home, "browse");
      for (const name of ["alpha", "Beta", ".hidden", "repository"]) {
        NodeFS.mkdirSync(NodePath.join(tree, name), { recursive: true });
      }
      gitIn(NodePath.join(tree, "repository"), "init", "-q");
      NodeFS.writeFileSync(NodePath.join(tree, "notes.txt"), "notes\n");
      NodeFS.symlinkSync(repo, NodePath.join(tree, "linked"), "dir");

      const result = await run(
        Effect.gen(function* () {
          yield* createThread;
          const branches = yield* invoke<{
            current: string | null;
            defaultBranch: string | null;
            branches: ReadonlyArray<{ name: string; remote: string | null }>;
            truncated: boolean;
          }>("threads.branches", { folder: repo });
          interface Browsed {
            readonly path: string | null;
            readonly parent: string | null;
            readonly entries: ReadonlyArray<{ name: string; isRepository: boolean }>;
            readonly recent: ReadonlyArray<{ path: string }>;
          }
          const browsed = yield* invoke<Browsed>("threads.browse", { path: tree });
          const homeFolder = yield* invoke<Browsed>("threads.browse", {});
          const intoLink = yield* invoke<Browsed>("threads.browse", {
            path: NodePath.join(tree, "linked"),
          });
          return {
            branches: {
              ...branches,
              branches: branches.branches.map((branch) => `${branch.remote ?? "-"} ${branch.name}`),
            },
            notRepository: yield* refusalOf(invoke("threads.branches", { folder: tree })),
            browsed: {
              path: browsed.path,
              parent: browsed.parent,
              entries: browsed.entries,
              recent: browsed.recent.some(
                (project) => project.path === NodeFS.realpathSync(folder()),
              ),
            },
            home: homeFolder.path === NodeFS.realpathSync(NodeOS.homedir()),
            intoLink: intoLink.path,
            missing: yield* refusalOf(
              invoke("threads.browse", { path: NodePath.join(tree, "missing") }),
            ),
            relative: yield* refusalOf(invoke("threads.browse", { path: "browse" })),
          };
        }),
      );

      expect(result).toEqual({
        branches: {
          current: "newer",
          defaultBranch: "main",
          branches: ["- newer", "- main", "origin origin/main", "- older", "origin origin/topic"],
          truncated: false,
        },
        notRepository: `${NodeFS.realpathSync(tree)} is not in a Git repository.`,
        browsed: {
          path: NodeFS.realpathSync(tree),
          parent: NodeFS.realpathSync(home),
          entries: [
            {
              name: "alpha",
              path: NodePath.join(NodeFS.realpathSync(tree), "alpha"),
              isRepository: false,
            },
            {
              name: "Beta",
              path: NodePath.join(NodeFS.realpathSync(tree), "Beta"),
              isRepository: false,
            },
            {
              name: "linked",
              path: NodePath.join(NodeFS.realpathSync(tree), "linked"),
              isRepository: true,
            },
            {
              name: "repository",
              path: NodePath.join(NodeFS.realpathSync(tree), "repository"),
              isRepository: true,
            },
            {
              name: ".hidden",
              path: NodePath.join(NodeFS.realpathSync(tree), ".hidden"),
              isRepository: false,
            },
          ],
          recent: true,
        },
        home: true,
        intoLink: NodeFS.realpathSync(repo),
        missing: `There is no folder at ${NodePath.join(tree, "missing")}.`,
        relative: "The folder must be an absolute path, not browse.",
      });
    },
  );

  it(
    "settles a thread out of threads.list and unsettles it back, refusing while its run is unfinished",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "Work");
          const turn = yield* nextTurn(threadId);
          const whileRunning = yield* refusalOf(invoke("threads.settle", { threadId }));
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          const settledOf = Effect.map(
            invoke<{ thread: { settled: boolean } }>("threads.read", { threadId }),
            (detail) => detail.thread.settled,
          );
          const before = yield* settledOf;
          yield* invoke("threads.settle", { threadId });
          const settled = {
            active: (yield* listed(false)).includes(threadId),
            settled: (yield* listed(true)).includes(threadId),
            read: yield* settledOf,
          };
          yield* invoke("threads.unsettle", { threadId });
          const unsettled = {
            active: (yield* listed(false)).includes(threadId),
            settled: (yield* listed(true)).includes(threadId),
            read: yield* settledOf,
          };
          return { threadId, whileRunning, before, settled, unsettled };
        }),
      );

      expect(result).toEqual({
        threadId: result.threadId,
        whileRunning: `Thread ${result.threadId} is still running. Stop it before settling.`,
        before: false,
        settled: { active: false, settled: true, read: true },
        unsettled: { active: true, settled: false, read: false },
      });
    },
  );

  it(
    "pins, moves, snoozes, renames and marks a thread read and unread, each seen on the shell stream, and refuses an agent the read state",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "Work");
          const turn = yield* nextTurn(threadId);
          yield* complete(turn.turn);
          yield* thread.waitFor(runEnded(turn.runId, "completed"));
          const shell = yield* follow("threads.shell", {});
          yield* shell.waitFor((item) => item.kind === "snapshot");
          const step = (id: string, input: object, seen: (row: ShellThread) => boolean) =>
            Effect.andThen(
              invoke(id, { threadId, ...input }),
              Effect.map(
                shell.waitFor(
                  (item) =>
                    item.kind === "thread.updated" &&
                    item.thread?.id === threadId &&
                    seen(item.thread),
                ),
                ({ item }) => item.thread,
              ),
            );
          const wakeAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
          const pinned = yield* step(
            "threads.pin",
            { orderKey: "a" },
            (row) => row.pinnedAt != null,
          );
          const movedPinned = yield* step(
            "threads.reorder",
            { section: "pinned", orderKey: "b" },
            (row) => row.pinOrderKey === "b",
          );
          const unpinned = yield* step("threads.unpin", {}, (row) => row.pinnedAt == null);
          const movedActive = yield* step(
            "threads.reorder",
            { section: "active", orderKey: "m" },
            (row) => row.activeOrderKey === "m",
          );
          const snoozed = yield* step(
            "threads.snooze",
            { until: wakeAt },
            (row) => row.snoozedUntil != null,
          );
          const woken = yield* step("threads.unsnooze", {}, (row) => row.snoozedUntil == null);
          const kept = yield* step(
            "threads.setAutoSettle",
            { enabled: false },
            (row) => row.autoSettleDisabledAt != null,
          );
          const released = yield* step(
            "threads.setAutoSettle",
            { enabled: true },
            (row) => row.autoSettleDisabledAt == null,
          );
          const renamed = yield* step(
            "threads.rename",
            { title: "  Tidy the sidebar  " },
            (row) => row.title === "Tidy the sidebar",
          );
          const visited = yield* step("threads.visit", {}, (row) => !unread(row));
          const markedUnread = yield* step("threads.markUnread", {}, unread);
          const agentVisit = yield* refusalOf(
            Effect.flatMap(KernelClient.KernelClient, (client) =>
              client["command.invoke"]({
                id: "threads.visit",
                input: { threadId },
                caller: { who: "agent", level: "full-access" },
              }),
            ),
          );
          const botVisit = yield* refusalOf(
            Effect.flatMap(KernelClient.KernelClient, (client) =>
              client["command.invoke"]({
                id: "threads.visit",
                input: { threadId },
                caller: { who: "bot", level: "full-access" },
              }),
            ),
          );
          const pastSnooze = yield* refusalOf(
            invoke("threads.snooze", { threadId, until: "2020-01-01T00:00:00.000Z" }),
          );
          return {
            pinned: { pinnedAt: pinned?.pinnedAt != null, pinOrderKey: pinned?.pinOrderKey },
            movedPinned: movedPinned?.pinOrderKey,
            unpinned: unpinned?.pinOrderKey,
            movedActive: movedActive?.activeOrderKey,
            snoozed: snoozed?.snoozedUntil === wakeAt,
            woken: woken?.snoozedUntil,
            kept: kept?.autoSettleDisabledAt != null,
            released: released?.autoSettleDisabledAt,
            renamed: renamed?.title,
            visited: visited === undefined ? undefined : unread(visited),
            markedUnread: markedUnread === undefined ? undefined : unread(markedUnread),
            agentVisit,
            botVisit,
            pastSnooze,
          };
        }),
      );

      expect(result).toEqual({
        pinned: { pinnedAt: true, pinOrderKey: "a" },
        movedPinned: "b",
        unpinned: null,
        movedActive: "m",
        snoozed: true,
        woken: null,
        kept: true,
        released: null,
        renamed: "Tidy the sidebar",
        visited: false,
        markedUnread: true,
        agentVisit: "CommandNotExposed",
        botVisit:
          "Only the person using Unblock marks a thread read or unread; an agent reading a thread leaves its unread state as it is.",
        pastSnooze: expect.stringMatching(
          /snooze wake time 2020-01-01T00:00:00.000Z is not in the future/,
        ),
      });
    },
  );

  it(
    "keeps the 25 newest settled rows by default and streams older rows as the sidebar expands",
    SLOW,
    async () => {
      const settledFolder = NodePath.join(home, "settled");
      NodeFS.mkdirSync(settledFolder);
      interface Page {
        readonly threads: ReadonlyArray<{ readonly id: string }>;
        readonly nextCursor: string | null;
      }
      const result = await run(
        Effect.gen(function* () {
          const threadIds = yield* Effect.forEach(Array.from({ length: 27 }), () =>
            Effect.map(createAt(settledFolder), ({ threadId }) => threadId),
          );
          yield* Effect.forEach(threadIds, (threadId) => invoke("threads.settle", { threadId }));
          const { projection } = yield* invoke<{ projection: { thread: { projectId: string } } }>(
            "threads.get",
            { threadId: threadIds[0] },
          );
          const shell = yield* follow("threads.shell", {});
          const { snapshot } = (yield* shell.waitFor((each) => each.kind === "snapshot")).item;
          const page = (cursor?: string) =>
            invoke<Page>("threads.olderSettled", {
              projectId: projection.thread.projectId,
              limit: 1,
              ...(cursor === undefined ? {} : { cursor }),
            });
          const first = yield* page();
          const second = yield* page(first.nextCursor ?? "");
          const settled = yield* listed(true);
          const sidebar = yield* follow("threads.sidebar", { olderSettledLimit: 1 });
          const expanded = (yield* sidebar.next).item;
          const included = expanded.rows?.find((row) => row.threadId === threadIds[1]);
          expect(included?.section).toBe("settled");
          const restored = yield* follow("threads.sidebar", { settledSince: included?.settledAt });
          const reopened = (yield* restored.next).item;
          yield* invoke("threads.rename", { threadId: threadIds[1], title: "Revised schedule" });
          const renamed = yield* sidebar.waitFor((item) => item.row?.threadId === threadIds[1]);
          const oldest = invoke("threads.exists", { threadId: threadIds[0] });
          expect(yield* oldest).toEqual({ exists: true });
          yield* Effect.forEach(threadIds, (threadId) => invoke("threads.delete", { threadId }));
          expect(yield* oldest).toEqual({ exists: false });
          const inSnapshot = new Set(snapshot?.threads.map((thread) => thread.id));
          return {
            threadIds,
            inSnapshot: threadIds.map((threadId) => inSnapshot.has(threadId)),
            count: snapshot?.olderSettled?.counts.find(
              (count) => count.projectId === projection.thread.projectId,
            )?.count,
            pages: [first, second].map(({ threads, nextCursor }) => ({
              threads: threads.map((thread) => thread.id),
              more: nextCursor !== null,
            })),
            allSettledListed: threadIds.every((threadId) => settled.includes(threadId)),
            windows: [expanded, reopened].map((item) => ({
              visible: threadIds
                .slice(0, 2)
                .filter((id) => item.rows?.some((row) => row.threadId === id)),
              remaining: item.olderSettled?.find((p) => p.projectId === projection.thread.projectId)
                ?.count,
            })),
            updatedTitle: renamed.item.row?.title,
          };
        }),
      );

      const [oldest, secondOldest] = result.threadIds;
      expect({ ...result, threadIds: undefined }).toEqual({
        inSnapshot: [false, false, ...Array.from({ length: 25 }, () => true)],
        count: 2,
        pages: [
          { threads: [secondOldest], more: true },
          { threads: [oldest], more: false },
        ],
        allSettledListed: true,
        windows: [
          { visible: [secondOldest], remaining: 1 },
          { visible: [secondOldest], remaining: 1 },
        ],
        updatedTitle: "Revised schedule",
      });
    },
  );

  it(
    "keeps a sidebar row per thread, in its section, moved by one change each, and resumed after a sequence sends only the row changed while no one was subscribed",
    SLOW,
    async () => {
      const sidebarFolder = NodePath.join(home, "sidebar");
      NodeFS.mkdirSync(sidebarFolder);
      const result = await run(
        Effect.gen(function* () {
          const { threadId } = yield* createAt(sidebarFolder);
          const subscribed = yield* Effect.scoped(
            Effect.gen(function* () {
              const sidebar = yield* follow("threads.sidebar", {});
              const { item: snapshot } = yield* sidebar.waitFor((item) => item.kind === "snapshot");
              const about = (item: Item) =>
                item.row?.threadId === threadId || item.threadId === threadId;
              const rowWhere = (seen: (row: SidebarRow) => boolean) =>
                Effect.map(
                  sidebar.waitFor(
                    (item) => item.kind === "row.updated" && about(item) && seen(item.row!),
                  ),
                  ({ item }) => item.row!,
                );

              yield* send(threadId, "Tidy the sidebar");
              const turn = yield* nextTurn(threadId);
              const working = yield* rowWhere((row) => row.working);
              const { requestId } = yield* invoke<{ requestId: string }>("scripted.approval", {
                turn: turn.turn,
                nativeId: "approve-sidebar",
              });
              const asking = yield* rowWhere((row) => row.needsYou === "approval");
              yield* invoke("threads.respond", { threadId, requestId, decision: "accept" });
              yield* invoke("scripted.next-response", {});
              yield* complete(turn.turn);
              yield* rowWhere((row) => !row.working && row.needsYou === null);

              const move = (id: string, input: object, section: string) =>
                Effect.gen(function* () {
                  const from = sidebar.seen.length;
                  yield* invoke(id, { threadId, ...input });
                  const row = yield* rowWhere((each) => each.section === section);
                  return {
                    row,
                    kinds: [
                      ...new Set(
                        sidebar.seen
                          .slice(from)
                          .flatMap(({ item }) => (about(item) ? [item.kind] : [])),
                      ),
                    ],
                  };
                });
              const wakeAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
              const pinned = yield* move("threads.pin", {}, "pinned");
              const unpinned = yield* move("threads.unpin", {}, "active");
              const snoozed = yield* move("threads.snooze", { until: wakeAt }, "snoozed");
              const unsnoozed = yield* move("threads.unsnooze", {}, "active");
              const settled = yield* move("threads.settle", {}, "settled");
              const unsettled = yield* move("threads.unsettle", {}, "active");
              yield* invoke("threads.rename", { threadId, title: "Sidebar renamed" });
              const renamed = yield* rowWhere((row) => row.title === "Sidebar renamed");

              return {
                seen: {
                  inSnapshot: snapshot.rows?.find((row) => row.threadId === threadId)?.section,
                  working: { working: working.working, since: typeof working.workingSince },
                  asking: asking.needsYou,
                  moves: [pinned, unpinned, snoozed, unsnoozed, settled, unsettled].map(
                    ({ row, kinds }) => ({ section: row.section, kinds }),
                  ),
                  wakesAt: snoozed.row.wakesAt === wakeAt,
                  settledAt: typeof settled.row.settledAt,
                  renamed: renamed.section,
                },
                last: sidebar.seen.at(-1)!.sequence,
              };
            }),
          );

          yield* invoke("threads.pin", { threadId });
          const resumed = yield* follow("threads.sidebar", {}, subscribed.last);
          const caughtUp = yield* resumed.waitFor((item) => item.kind === "resumed");

          yield* invoke("threads.delete", { threadId });
          const removed = yield* resumed.waitFor(
            (item) => item.kind === "row.removed" && item.threadId === threadId,
          );
          return {
            ...subscribed.seen,
            resumed: resumed.seen
              .slice(0, resumed.seen.indexOf(caughtUp) + 1)
              .map(({ item }) => ({ kind: item.kind, section: item.row?.section })),
            removed: removed.item.kind,
          };
        }),
      );

      const oneChange = ["row.updated"];
      expect(result).toEqual({
        inSnapshot: "active",
        working: { working: true, since: "string" },
        asking: "approval",
        moves: [
          { section: "pinned", kinds: oneChange },
          { section: "active", kinds: oneChange },
          { section: "snoozed", kinds: oneChange },
          { section: "active", kinds: oneChange },
          { section: "settled", kinds: oneChange },
          { section: "active", kinds: oneChange },
        ],
        wakesAt: true,
        settledAt: "string",
        renamed: "active",
        resumed: [
          { kind: "row.updated", section: "pinned" },
          { kind: "resumed", section: undefined },
        ],
        removed: "row.removed",
      });
    },
  );

  it(
    "discards edits only in the confirmed checkout, refusing a stale path or branch",
    SLOW,
    async () => {
      const scratch = scratchRepository("confirmed");
      await run(
        Effect.gen(function* () {
          const { threadId, worktreePath, branch } = yield* createIn(scratch.repo);
          if (!branch || !worktreePath) throw new Error("Expected a managed checkout");
          const file = NodePath.join(worktreePath, "draft.md");
          NodeFS.writeFileSync(file, "unsaved");
          const discardWorktree = { worktreePath, branch };
          const remove = (target: typeof discardWorktree) =>
            invoke("threads.delete", { threadId, discardWorktree: target });
          const changed = expect.stringContaining("checkout changed");
          expect(yield* refusalOf(remove({ branch, worktreePath: scratch.repo }))).toEqual(changed);
          expect(yield* refusalOf(remove({ worktreePath, branch: "main" }))).toEqual(changed);
          gitIn(worktreePath, "switch", "--detach");
          expect(yield* refusalOf(remove(discardWorktree))).toEqual(changed);
          expect(NodeFS.readFileSync(file, "utf8")).toBe("unsaved");
          gitIn(worktreePath, "switch", branch);
          yield* remove(discardWorktree);
          expect(NodeFS.existsSync(worktreePath)).toBe(false);
          expect(yield* listed(false)).not.toContain(threadId);
        }),
      );
    },
  );

  it(
    "deletes a thread with its worktree, its un/ branch and its checkpoints, refusing before anything is deleted to lose changes or commits no other branch or remote has",
    SLOW,
    async () => {
      const scratch = scratchRepository("delete");
      NodeFS.writeFileSync(NodePath.join(scratch.repo, ".git", "info", "exclude"), ".env\n");
      const branches = () =>
        gitIn(scratch.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
      const result = await run(
        Effect.gen(function* () {
          const edited = yield* createIn(scratch.repo);
          const worktree = edited.worktreePath ?? "";
          const check = invoke("threads.checkDelete", { threadId: edited.threadId });
          const beforeEdit = yield* check;
          const thread = yield* watchThread(edited.threadId);
          yield* turnWriting(thread, edited.threadId, 1, { "notes.txt": "one\n" });
          const afterEdit = yield* check;
          const discardWorktree = { worktreePath: worktree, branch: edited.branch };
          const changes = yield* refusalOf(deleteThread(edited.threadId));
          gitIn(worktree, "add", "-A");
          gitIn(worktree, "commit", "-q", "-m", "only on the thread's branch");
          const commits = yield* refusalOf(deleteThread(edited.threadId));
          NodeFS.writeFileSync(NodePath.join(worktree, "more.txt"), "two\n");
          const withCommit = yield* check;
          const protectedCommit = yield* refusalOf(
            invoke("threads.delete", { threadId: edited.threadId, discardWorktree }),
          );
          const afterRefusals = {
            thread: (yield* listed(false)).includes(edited.threadId),
            worktree: NodeFS.existsSync(worktree),
            branch: branches().includes(edited.branch ?? ""),
            refs: scratch.checkpointRefs().length,
          };
          const discarded = yield* deleteThread(edited.threadId, true);

          const kept = yield* createIn(scratch.repo);
          gitIn(kept.worktreePath ?? "", "commit", "-q", "--allow-empty", "-m", "kept elsewhere");
          gitIn(scratch.repo, "branch", "keep", kept.branch ?? "");
          const keptDeleted = yield* deleteThread(kept.threadId);

          const clean = yield* createIn(scratch.repo);
          NodeFS.writeFileSync(NodePath.join(clean.worktreePath ?? "", ".env"), "TOKEN=1\n");
          const cleanDeleted = yield* deleteThread(clean.threadId);

          const gone = yield* createIn(scratch.repo);
          gitIn(
            gone.worktreePath ?? "",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "only on its branch",
          );
          NodeFS.rmSync(gone.worktreePath ?? "", { recursive: true });
          const goneCommits = yield* refusalOf(deleteThread(gone.threadId));
          const goneKept = branches().includes(gone.branch ?? "");
          yield* deleteThread(gone.threadId, true);
          return {
            edited,
            beforeEdit,
            afterEdit,
            withCommit,
            protectedCommit,
            changes,
            commits,
            afterRefusals,
            discarded,
            kept,
            keptDeleted,
            clean,
            cleanDeleted,
            gone,
            goneCommits,
            goneKept,
          };
        }),
      );

      const { edited, kept, clean, gone } = result;
      expect({
        ...result,
        edited: undefined,
        kept: undefined,
        clean: undefined,
        gone: undefined,
        exists: [edited, kept, clean].map((created) =>
          NodeFS.existsSync(created.worktreePath ?? ""),
        ),
        branches: branches().toSorted(),
        refs: scratch.checkpointRefs(),
      }).toEqual({
        beforeEdit: { allowed: true },
        afterEdit: {
          allowed: false,
          reason: `This deletes the thread and permanently discards uncommitted changes in ${edited.branch}.`,
          discardWorktree: { worktreePath: edited.worktreePath, branch: edited.branch },
        },
        withCommit: { allowed: false, reason: result.commits },
        protectedCommit: result.commits,
        changes: `The worktree for ${edited.branch} has uncommitted changes. Commit them or move them out of the worktree first.`,
        commits: `This would erase 1 commit in ${edited.branch}. Save a copy first.`,
        afterRefusals: { thread: true, worktree: true, branch: true, refs: 2 },
        discarded: {
          threadId: edited.threadId,
          sequence: expect.any(Number),
          checkpointRefsDeleted: 2,
          worktree: removedWorktree(edited),
        },
        keptDeleted: expect.objectContaining({ worktree: removedWorktree(kept) }),
        cleanDeleted: expect.objectContaining({ worktree: removedWorktree(clean, [".env"]) }),
        goneCommits: `This would erase 1 commit in ${gone.branch}. Save a copy first.`,
        goneKept: true,
        exists: [false, false, false],
        branches: ["keep", "main"],
        refs: [],
      });
    },
  );

  it(
    "deletes a thread whose run is in progress once the run has stopped, with its worktree, its un/ branch and its checkpoints",
    SLOW,
    async () => {
      const scratch = scratchRepository("delete-running");
      const before = scratch.state();
      const result = await run(
        Effect.gen(function* () {
          const created = yield* createIn(scratch.repo);
          const thread = yield* watchThread(created.threadId);
          yield* turnWriting(thread, created.threadId, 1, { "notes.txt": "one\n" });
          yield* send(created.threadId, "Turn 2");
          const turn = yield* nextTurn(created.threadId);
          yield* invoke("scripted.write", { turn: turn.turn, path: "notes.txt", content: "two\n" });
          const deleted = yield* deleteThread(created.threadId, true);
          const stopped = yield* thread.waitFor(runSettled(turn.runId));
          return { created, deleted, stopped: stopped.item.event?.payload.status };
        }),
      );

      expect({
        ...result,
        created: undefined,
        worktreeGone: !NodeFS.existsSync(result.created.worktreePath ?? ""),
        main: scratch.state(),
        refs: scratch.checkpointRefs(),
      }).toEqual({
        deleted: {
          threadId: result.created.threadId,
          sequence: expect.any(Number),
          checkpointRefsDeleted: expect.any(Number),
          worktree: removedWorktree(result.created),
        },
        stopped: "interrupted",
        worktreeGone: true,
        main: before,
        refs: [],
      });
    },
  );

  it(
    "deletes a thread that works in the user's checkout without touching its folder or branch, and keeps a worktree with its branch while another thread works in it",
    SLOW,
    async () => {
      const scratch = scratchRepository("delete-kept");
      gitIn(scratch.repo, "checkout", "-q", "-b", "mine");
      gitIn(scratch.repo, "commit", "-q", "--allow-empty", "-m", "only on my branch");
      NodeFS.writeFileSync(NodePath.join(scratch.repo, "app.txt"), "mine, not committed\n");
      const result = await run(
        Effect.gen(function* () {
          const inFolder = yield* createIn(scratch.repo, { type: "folder" });
          const folderDeleted = yield* deleteThread(inFolder.threadId);
          const failed = yield* refusalOf(send(inFolder.threadId, "A message after deletion"));
          expect(failed).not.toContain(inFolder.threadId);
          expect(failed).not.toContain(scratch.repo);
          expect(failed).toMatch(/new thread/i);

          const shared = yield* createIn(scratch.repo);
          const worktree = shared.worktreePath ?? "";
          NodeFS.writeFileSync(NodePath.join(worktree, "draft.txt"), "not committed\n");
          const inside = yield* createIn(worktree, { type: "folder" });
          const sharedDeleted = yield* deleteThread(shared.threadId);
          return {
            folderDeleted,
            shared,
            inside: inside.threadId,
            sharedDeleted,
            gone: yield* refusalOf(invoke("threads.read", { threadId: shared.threadId })),
            draft: read(worktree, "draft.txt"),
          };
        }),
      );

      const { shared } = result;
      expect({
        ...result,
        shared: undefined,
        checkout: {
          branch: gitIn(scratch.repo, "branch", "--show-current"),
          status: gitIn(scratch.repo, "status", "--porcelain"),
          log: gitIn(scratch.repo, "log", "-1", "--format=%s"),
        },
        branches: gitIn(scratch.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")
          .split("\n")
          .toSorted(),
      }).toEqual({
        folderDeleted: expect.objectContaining({ checkpointRefsDeleted: 0, worktree: null }),
        inside: result.inside,
        sharedDeleted: expect.objectContaining({
          worktree: {
            worktreePath: shared.worktreePath,
            branch: shared.branch,
            removed: false,
            kept: `Thread ${result.inside} works in it too, so it stays with its branch.`,
            branchDeleted: false,
          },
        }),
        gone: `There is no thread ${shared.threadId}.`,
        draft: "not committed\n",
        checkout: { branch: "mine", status: "M app.txt", log: "only on my branch" },
        branches: ["main", "mine", shared.branch].toSorted(),
      });
    },
  );

  it(
    "never lets a thread's agent delete or settle its own thread or act on another, nor anyone delete or settle a thread above their level",
    SLOW,
    async () => {
      const other = await run(createThread);
      const own = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          yield* send(threadId, "Tidy up");
          return { threadId, ...(yield* nextTurn(threadId)) };
        }),
      );
      if (own.mcp === undefined) throw new Error("No MCP session.");
      const ownAgent = await connect(own.mcp.url, own.mcp.authorization);
      const lower = await agent("auto");
      try {
        const result = {
          ownCheck: await ownAgent.call("threads_checkDelete", { threadId: own.threadId }),
          ownDelete: await ownAgent.call("threads_delete", { threadId: own.threadId }),
          ownSettle: await ownAgent.call("threads_settle", { threadId: own.threadId }),
          otherDelete: await ownAgent.call("threads_delete", { threadId: other }),
          lowerDelete: await lower.call("threads_delete", { threadId: other }),
          lowerSettle: await lower.call("threads_settle", { threadId: other }),
          stillListed: await run(
            Effect.map(
              invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", {
                limit: 100,
              }),
              ({ threads }) =>
                [own.threadId, other].every((id) => threads.some((each) => each.threadId === id)),
            ),
          ),
        };
        await run(
          Effect.gen(function* () {
            const thread = yield* watchThread(own.threadId);
            yield* complete(own.turn);
            yield* thread.waitFor(runEnded(own.runId, "completed"));
          }),
        );

        expect(result).toEqual({
          ownCheck: {
            text: "threads.checkDelete failed: A thread's agent cannot delete its own thread; the person using Unblock does.",
            isError: true,
          },
          ownDelete: {
            text: "threads.delete failed: A thread's agent cannot delete its own thread; the person using Unblock does.",
            isError: true,
          },
          ownSettle: {
            text: "threads.settle failed: A thread's agent cannot settle its own thread; the person using Unblock does.",
            isError: true,
          },
          otherDelete: {
            text: `threads.delete failed: The agent of thread ${own.threadId} can act only on its own thread, not on ${other}.`,
            isError: true,
          },
          lowerDelete: {
            text: `threads.delete failed: Thread ${other} runs at full-access, so deleting it needs the full-access level; this caller has auto.`,
            isError: true,
          },
          lowerSettle: {
            text: `threads.settle failed: Thread ${other} runs at full-access, so settling it needs the full-access level; this caller has auto.`,
            isError: true,
          },
          stillListed: true,
        });
      } finally {
        lower.kill();
      }
    },
  );

  it(
    "lists the worktrees with the threads that use them, flags one whose thread is gone, and removes it by path only inside the worktrees folder, when no thread uses it and no work is lost",
    SLOW,
    async () => {
      const scratch = scratchRepository("orphan");
      NodeFS.writeFileSync(
        NodePath.join(scratch.repo, ".git", "info", "exclude"),
        ".env\nnode_modules/\n",
      );
      const listWorktrees = invoke<
        ReadonlyArray<{
          path: string;
          repository: string | null;
          branch: string | null;
          threadIds: ReadonlyArray<string>;
          uncommittedChanges: boolean;
          commitsOnlyHere: number;
          unused: boolean;
        }>
      >("threads.worktrees", {});
      const result = await run(
        Effect.gen(function* () {
          const orphan = yield* leftoverIn(scratch.repo, { "notes.txt": "one\n" });
          const live = yield* createIn(scratch.repo);
          const orphanPath = orphan.worktreePath ?? "";
          const livePath = live.worktreePath ?? "";
          const fresh = (yield* listWorktrees).filter((entry) =>
            [orphanPath, livePath].includes(entry.path),
          );
          const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
          NodeFS.utimesSync(orphanPath, anHourAgo, anHourAgo);
          const later = (yield* listWorktrees).find((entry) => entry.path === orphanPath);

          const link = NodePath.join(home, "orphan-link");
          NodeFS.symlinkSync(orphanPath, link);
          NodeFS.writeFileSync(NodePath.join(orphanPath, ".env"), "TOKEN=1\n");
          NodeFS.mkdirSync(NodePath.join(orphanPath, "node_modules", "left-pad"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(orphanPath, "node_modules", "left-pad", "index.js"),
            "",
          );
          gitIn(scratch.repo, "worktree", "lock", "--reason", "kept by hand", orphanPath);
          const locked = yield* refusalOf(removeAt(link, true));
          gitIn(scratch.repo, "worktree", "unlock", orphanPath);
          const refused = {
            changes: yield* refusalOf(removeAt(link)),
            live: yield* refusalOf(removeAt(livePath, true)),
            outside: yield* refusalOf(removeAt(scratch.repo, true)),
            locked,
          };
          const removed = yield* removeAt(link, true);
          const after = (yield* listWorktrees).map((entry) => entry.path);
          return { orphan, live, fresh, later, refused, removed, after };
        }),
      );

      const orphanPath = result.orphan.worktreePath ?? "";
      const livePath = result.live.worktreePath ?? "";
      const entry = {
        repository: scratch.repo,
        uncommittedChanges: false,
        commitsOnlyHere: 0,
        unused: false,
      };
      expect({
        ...result,
        orphan: undefined,
        live: undefined,
        fresh: result.fresh.toSorted((left, right) =>
          left.path === orphanPath ? -1 : right.path === orphanPath ? 1 : 0,
        ),
        gone: NodeFS.existsSync(orphanPath),
        branches: gitIn(scratch.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")
          .split("\n")
          .toSorted(),
      }).toEqual({
        fresh: [
          {
            ...entry,
            path: orphanPath,
            branch: result.orphan.branch,
            threadIds: [],
            uncommittedChanges: true,
          },
          {
            ...entry,
            path: livePath,
            branch: result.live.branch,
            threadIds: [result.live.threadId],
          },
        ],
        later: expect.objectContaining({ path: orphanPath, threadIds: [], unused: true }),
        refused: {
          changes: `The worktree at ${NodePath.join(home, "orphan-link")} has uncommitted changes. Commit them or move them out of the worktree first.`,
          live: `Thread ${result.live.threadId} works in ${livePath}. Delete the thread to remove its worktree.`,
          outside: expect.stringMatching(
            new RegExp(
              `^${scratch.repo} is not a worktree folder in Unblock's worktrees folder \\(`,
            ),
          ),
          locked: expect.stringMatching(
            /^Could not remove the worktree at .*\. Git said: cannot remove a locked working tree, lock reason: kept by hand/,
          ),
        },
        removed: {
          worktreePath: orphanPath,
          branch: result.orphan.branch,
          branchDeleted: true,
          ignoredFiles: { count: 2, paths: [".env", "node_modules/"] },
          checkpointRefsDeleted: 0,
        },
        after: expect.not.arrayContaining([orphanPath]),
        gone: false,
        branches: [result.live.branch, "main"].toSorted(),
      });
    },
  );

  it(
    "treats a worktree as in use while its thread is still being started, so it cannot be removed by path or listed as unused",
    SLOW,
    async () => {
      const scratch = scratchRepository("starting");
      const gate = NodePath.join(home, "gates", "starting");
      NodeFS.mkdirSync(gate, { recursive: true });
      const reached = NodePath.join(gate, "reached");
      const release = NodePath.join(gate, "release");
      NodeChildProcess.execFileSync("mkfifo", [reached, release]);
      // Holds the new worktree's index refresh, after Git's lock on the new worktree is released.
      NodeFS.writeFileSync(
        NodePath.join(scratch.repo, ".git", "hooks", "post-index-change"),
        `#!/bin/sh\n[ -p "${reached}" ] && [ -f .git ] || exit 0\n[ -e "$(git rev-parse --git-dir)/locked" ] && exit 0\npwd -P > "${reached}"\ncat "${release}" > /dev/null\n`,
        { mode: 0o755 },
      );
      const result = await run(
        Effect.gen(function* () {
          const creating = yield* Effect.forkScoped(createIn(scratch.repo));
          const worktree = (yield* Effect.promise(() =>
            NodeFS.promises.readFile(reached, "utf8"),
          )).trim();
          NodeFS.rmSync(reached);
          const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
          NodeFS.utimesSync(worktree, anHourAgo, anHourAgo);
          const whileStarting = {
            removal: yield* refusalOf(
              invoke("threads.removeWorktree", { path: worktree, discardChanges: true }),
            ),
            listed: (yield* invoke<ReadonlyArray<{ path: string; unused: boolean }>>(
              "threads.worktrees",
              {},
            )).find((entry) => entry.path === worktree),
          };
          yield* Effect.promise(() => NodeFS.promises.writeFile(release, "go"));
          const created = yield* Fiber.join(creating);
          return { worktree, whileStarting, created };
        }),
      );

      expect(result).toEqual({
        worktree: result.created.worktreePath,
        whileStarting: {
          removal: `A thread is being started in ${result.worktree}. Try again once it has started.`,
          listed: { ...result.whileStarting.listed, unused: false },
        },
        created: expect.objectContaining({ branch: expect.any(String) }),
      });
      expect(NodeFS.existsSync(NodePath.join(result.worktree, "README.md"))).toBe(true);
    },
  );
});

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `un` on this test's home with `env` added, to its end. */
const unWith = (env: Record<string, string>, args: ReadonlyArray<string>) =>
  new Promise<Ran>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Starts `un mcp` at `level` and speaks newline-delimited JSON-RPC to it. */
const agent = async (level: string) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "mcp", "--level", level], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = new Map<number, (message: McpReply) => void>();
  NodeReadline.createInterface({ input: child.stdout! }).on("line", (line) => {
    const message = JSON.parse(line) as McpReply;
    if (message.id !== undefined) replies.get(message.id)?.(message);
  });
  let nextId = 0;
  const request = (method: string, params: object = {}) =>
    new Promise<McpReply>((resolve) => {
      nextId += 1;
      replies.set(nextId, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: nextId, method, params })}\n`);
    });
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  child.stdin!.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  return {
    tools: async () => ((await request("tools/list")).result?.tools ?? []).map((tool) => tool.name),
    inputSchema: async (name: string) =>
      ((await request("tools/list")).result?.tools ?? []).find((tool) => tool.name === name)
        ?.inputSchema,
    call: async (name: string, input: object) => {
      const reply = await request("tools/call", { name, arguments: input });
      return { text: reply.result?.content?.[0]?.text ?? "", isError: reply.result?.isError };
    },
    kill: () => child.kill(),
  };
};

interface JsonSchema {
  readonly type?: string;
  readonly description?: string;
  readonly required?: ReadonlyArray<string>;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
}

interface McpReply {
  readonly id?: number;
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string; readonly inputSchema?: JsonSchema }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
    readonly isError?: boolean;
  };
}
