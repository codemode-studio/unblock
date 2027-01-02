import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { AccessLevel } from "@unblock/contracts/caller";
import { THREAD_CREDENTIAL_ENV } from "@unblock/contracts/kernel";
import { BUNDLED_MODEL_MANIFEST } from "@unblock/orchestration/provider/ModelManifest";
import { SERVER_FAILURE_INTERRUPT_NOTE } from "@unblock/orchestration/orchestration/RestartBackgroundNote";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { breakClaude, holdClaude, lastPrint } from "./fake-claude.ts";
import { connect } from "./http-mcp.ts";
import { IN_ORDER } from "./in-order.ts";
import { invokeAs } from "./scripted-kernel.ts";
import {
  REPO,
  MAIN,
  SLOW,
  home,
  kernel,
  extensions,
  folder,
  copyScripted,
  logWaiters,
  startKernel,
  stopKernel,
  run,
  until,
  bothActive,
  invoke,
  type Payload,
  type Item,
  type ShellThread,
  type SidebarRow,
  type Seen,
  follow,
  watchThread,
  event,
  runEnded,
  runSettled,
  createAt,
  refusal,
  createThreadIn,
  createThread,
  type Sent,
  send,
  nextTurn,
  complete,
  createIn,
  refusalText,
  refusalOf,
  fileIn,
  mcpAt,
} from "./threads-kernel.ts";

const TWIN = NodeURL.fileURLToPath(new URL("./fixtures/scripted-twin", import.meta.url));

const CLAUDE_OFF = NodeURL.fileURLToPath(new URL("./fixtures/agent-claude-off", import.meta.url));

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

interface Listed {
  readonly id: string;
  readonly available: boolean;
  readonly reason?: string;
  readonly checking?: boolean;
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

const projectOf = (path: string) =>
  Effect.flatMap(createAt(path), ({ threadId }) =>
    Effect.map(
      invoke<{ projection: { thread: { projectId: string } } }>("threads.get", {
        threadId,
      }),
      (detail) => detail.projection.thread.projectId,
    ),
  );

const userMessages = (threadId: string) =>
  Effect.map(
    invoke<{ projection: { messages: ReadonlyArray<Payload> } }>("threads.get", { threadId }),
    ({ projection }) =>
      projection.messages
        .filter((message) => message.role === "user")
        .map(({ id, text }) => ({ id, text })),
  );

/** A thread whose first run streamed a text and a tool item, and the sequence it ended on. */
let streamed: { readonly threadId: string; readonly last: number } | undefined;

const streamedThread = () => {
  if (streamed === undefined) throw new Error("The streaming test did not run.");
  return streamed;
};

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

const commandItem = (status: string) =>
  event("turn-item.updated", (item) => item.type === "command_execution" && item.status === status);

const asCaller = (id: string, input: object, level: AccessLevel) =>
  refusalOf(
    Effect.flatMap(KernelClient.KernelClient, (client) =>
      client["command.invoke"]({ id, input, caller: { level } }),
    ),
  );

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
      yield* thread.waitFor(event("provider-turn.updated", (taken) => taken.status === "running"));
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

const turnOf = (accessMode: string, title: string) =>
  run(
    Effect.gen(function* () {
      const threadId = yield* createThreadIn(accessMode, title);
      yield* send(threadId, "Look around");
      return { threadId, ...(yield* nextTurn(threadId)) };
    }),
  );

describe("the threads extension", IN_ORDER, () => {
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
          yield* step(
            "text",
            { itemId: "answer", text: "Looking.\n\n", completed: false },
            event("message.updated", (message) => message.role === "assistant"),
          );
          yield* step(
            "tool",
            { itemId: "ls", command: "ls", completed: false },
            commandItem("running"),
          );
          yield* step(
            "tool",
            { itemId: "ls", command: "ls", output: "README.md\n", completed: true },
            commandItem("completed"),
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
    "gives the agent instructions after the message, started, queued or steered, and keeps them out of its text",
    SLOW,
    async () => {
      const instructions = "Use automations.create.";
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const ask = (text: string, more: object = {}) =>
            invoke<Sent>("threads.send", { threadId, text, instructions, ...more });
          yield* ask("Set up a task", { messageId: "asked" });
          const first = yield* nextTurn(threadId);
          const changed = yield* refusalOf(
            ask("Set up a task", { messageId: "asked", instructions: "Something else." }),
          );
          const byAgent = yield* refusalOf(
            invokeAs({ who: "agent", level: "full-access" }, "threads.send", {
              threadId,
              text: "Hello",
              instructions,
            }),
          );
          yield* ask("Then list them", { mode: "queue" });
          yield* ask("Fridays only");
          const steer = yield* invoke<{ text: string }>("scripted.next-steer", {});
          yield* complete(first.turn);
          const second = yield* nextTurn(threadId);
          yield* complete(second.turn);
          const { projection } = yield* invoke<{
            projection: {
              messages: ReadonlyArray<{
                role: string;
                text: string;
                context?: { records: ReadonlyArray<{ kind: string; payload: string }> };
              }>;
            };
          }>("threads.get", { threadId });
          return {
            heard: [first.text, steer.text, second.text],
            changed,
            byAgent,
            kept: projection.messages
              .filter(({ role }) => role === "user")
              .map(({ text, context }) => [text, context?.records[0]?.payload]),
          };
        }),
      );

      const texts = ["Set up a task", "Fridays only", "Then list them"];
      expect(result.heard).toEqual(texts.map((text) => `${text}\n\n${instructions}`));
      expect(result.changed).toContain("already used");
      expect(result.byAgent).toContain("Only the app");
      expect(result.kept.toSorted()).toEqual(texts.map((text) => [text, instructions]).toSorted());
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
      const writer = await mcpAt("auto-accept-edits");
      const reader = await mcpAt("read-only");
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
            "threads_awaitBackground",
            "threads_branches",
            "threads_browse",
            "threads_cancelQueued",
            "threads_checkDelete",
            "threads_checkSend",
            "threads_clone",
            "threads_cloneCancel",
            "threads_context",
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
            "threads_lineage",
            "threads_linkIssue",
            "threads_linkPullRequest",
            "threads_list",
            "threads_listPresets",
            "threads_media",
            "threads_mergeBack",
            "threads_moveQueued",
            "threads_olderSettled",
            "threads_pin",
            "threads_place",
            "threads_placeOptions",
            "threads_previewHtml",
            "threads_providers",
            "threads_pullRequests",
            "threads_queue",
            "threads_read",
            "threads_removePreset",
            "threads_removeWorktree",
            "threads_rename",
            "threads_renderHtml",
            "threads_reorder",
            "threads_reorderModels",
            "threads_reorderPresets",
            "threads_requestSecret",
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
            "threads_sideChat",
            "threads_snooze",
            "threads_startQueued",
            "threads_steerQueued",
            "threads_stopBackground",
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
    "lets an agent send the first message to a thread it started, and no later one",
    SLOW,
    async () => {
      const starter = await turnOf("auto-accept-edits", "Starting thread");
      const bystander = await turnOf("auto-accept-edits", "Other thread");
      if (starter.mcp === undefined || bystander.mcp === undefined)
        throw new Error("No MCP session.");
      const agent = await connect(starter.mcp.url, starter.mcp.authorization);
      const other = await connect(bystander.mcp.url, bystander.mcp.authorization);
      const created = await agent.call("threads_create", {
        folder: folder(),
        modelSelection: { instanceId: "scripted", model: "scripted-model" },
        accessMode: "auto-accept-edits",
      });
      const { threadId } = JSON.parse(created.text) as { threadId: string };
      const first = { threadId, text: "Fix the upload", messageId: "first" };

      const byOther = await other.call("threads_send", first);
      const sent = JSON.parse((await agent.call("threads_send", first)).text) as Sent;
      const turn = await run(nextTurn(threadId));
      const again = JSON.parse((await agent.call("threads_send", first)).text) as Sent;
      const checked = JSON.parse(
        (await agent.call("threads_checkSend", { threadId, messageId: "first" })).text,
      ) as { recorded: boolean };
      const later = await agent.call("threads_send", { threadId, text: "And the download" });
      await run(
        Effect.forEach([turn.turn, starter.turn, bystander.turn], complete, { discard: true }),
      );

      const refused = (thread: string) => ({
        text: `threads.send failed: The agent of thread ${thread} can act only on its own thread and the tasks it delegated, not on ${threadId}.`,
        isError: true,
      });
      expect({
        byOther,
        runs: [sent.runId, again.runId],
        started: turn.text.endsWith("Fix the upload"),
        checked: checked.recorded,
        later,
      }).toEqual({
        byOther: refused(bystander.threadId),
        runs: [turn.runId, turn.runId],
        started: true,
        checked: true,
        later: refused(starter.threadId),
      });
    },
  );

  it(
    "refuses a caller that would start or drive an agent with more access than it has",
    SLOW,
    async () => {
      const { threadId: fullAccess } = streamedThread();
      const writer = await mcpAt("auto-accept-edits");
      const approver = await mcpAt("auto");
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
      const reader = await mcpAt("read-only");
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
          expect(fileIn(first.agentFolder, "notes.txt")).toBe("draft");
          expect(fileIn(second.agentFolder, "notes.txt")).toBeNull();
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
        missing: Array.from(
          own.instructions.matchAll(/`(threads_\w+)`/g),
          ([, name]) => name,
        ).filter((name) => name !== undefined && !tools.includes(name)),
        readOnlyTools: {
          all: own.mcp.readOnlyTools.toSorted(),
          some: ["threads_list", "terminal_read", "threads_send", "terminal_run"].filter((name) =>
            own.mcp?.readOnlyTools.includes(name),
          ),
        },
      }).toEqual({
        tools: { threads: 74, search: [] },
        shortTools: [
          "callTool",
          "mcp-servers_tools",
          "searchTools",
          "threads_create",
          "threads_delegate",
          "threads_previewHtml",
          "threads_read",
          "threads_renderHtml",
          "threads_requestSecret",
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
        missing: [],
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

  it(
    "activates Claude Code at once while its program is still being checked, and holds what is sent to it until then",
    SLOW,
    async () => {
      const override = NodePath.join(extensions(), "agent-claude");
      const createOnClaude = invoke<{ threadId: string }>("threads.create", {
        folder: null,
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
        accessMode: "approval-required",
      });
      const result = await run(
        Effect.gen(function* () {
          const { threadId } = yield* createOnClaude;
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
          const created = yield* Effect.forkChild(createOnClaude);
          const sent = yield* Effect.forkChild(
            invoke<{ delivery: string }>("threads.send", { threadId, text: "While it is checked" }),
          );
          const stillChecking = yield* listedClaude;
          release();
          let offered = firstOffer;
          while (offered?.available !== true) offered = yield* Queue.take(offers);
          const checked = yield* listedClaude;
          return {
            checking: checking?.reason,
            firstOffer: firstOffer?.reason,
            stillChecking: stillChecking?.checking,
            created: typeof (yield* Fiber.join(created)).threadId,
            sent: (yield* Fiber.join(sent)).delivery,
            offered: offered.available,
            checked: checked?.available,
            checkedAgain: checked?.checking,
          };
        }),
      );

      expect(result).toEqual({
        checking: "Checking whether Claude Code can run.",
        firstOffer: "Checking whether Claude Code can run.",
        stillChecking: true,
        created: "string",
        sent: "started",
        offered: true,
        checked: true,
        checkedAgain: undefined,
      });
    },
  );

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

const titled = (threadId: string, title: string) => (item: Item) =>
  item.kind === "thread.updated" && item.thread?.id === threadId && item.thread.title === title;

const rowTitled = (threadId: string, title: string) => (item: Item) =>
  item.kind === "row.updated" && item.row?.threadId === threadId && item.row.title === title;

const rowTitling = (threadId: string, titling: boolean) => (item: Item) =>
  item.kind === "row.updated" &&
  item.row?.threadId === threadId &&
  (item.row.titling === true) === titling;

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

describe("work an agent leaves in the background", () => {
  const SUITE = { taskId: "suite", kind: "command", description: "Run the suite" };
  const SERVER = { taskId: "server", kind: "command", description: "Dev server" };

  it(
    "keeps the thread in Working only while its agent waits on it, and ends when the thread is stopped",
    SLOW,
    async () => {
      const { threadId, turn, runId, mcp } = await turnWith("Check it");
      if (mcp === undefined) throw new Error("No MCP session.");
      const agent = await connect(mcp.url, mcp.authorization);
      await run(invoke("scripted.background", { turn, tasks: [SUITE, SERVER] }));
      const unknown = await agent.call("threads_awaitBackground", { taskIds: ["gone"] });
      const marked = await agent.call("threads_awaitBackground", { taskIds: ["suite"] });
      const person = await run(
        refusalOf(invoke("threads.awaitBackground", { taskIds: ["suite"] })),
      );
      const result = await run(
        Effect.gen(function* () {
          const sidebar = yield* follow("threads.sidebar", {});
          const row = (is: (row: SidebarRow) => boolean) =>
            sidebar
              .waitFor((item) => item.row?.threadId === threadId && is(item.row))
              .pipe(Effect.map(({ item }) => item.row));
          yield* complete(turn);
          const waiting = yield* row(({ working }) => !working);
          const stopped = yield* invoke("threads.interrupt", { threadId });
          const after = yield* row(({ section }) => section === "active");
          return {
            waiting,
            stopped,
            after,
            again: yield* invoke("threads.interrupt", { threadId }),
          };
        }),
      );

      expect(unknown.text).toContain("None of these IDs is running background work");
      expect(JSON.parse(marked.text)).toEqual({ matched: ["suite"], unmatched: [] });
      expect(person).toContain("Only a thread's own agent says what it waits on.");
      expect(result.waiting).toMatchObject({
        section: "working",
        needsYou: null,
        waitingSince: expect.any(String),
      });
      expect(result.stopped).toEqual({ threadId, runId, status: "interrupt_requested" });
      expect(result.after?.waitingSince).toBeUndefined();
      expect(result.again).toEqual({ threadId, runId: null, status: "no_active_run" });
    },
  );

  it("counts a wait on from the start of the work after its agent wakes", SLOW, async () => {
    const { threadId, turn, mcp } = await turnWith("Check it");
    if (mcp === undefined) throw new Error("No MCP session.");
    const agent = await connect(mcp.url, mcp.authorization);
    const task = await agent.call("threads_delegate", { task: "Read the log" });
    const { childThreadId } = JSON.parse(task.text) as { childThreadId: string };
    const result = await run(
      Effect.gen(function* () {
        const child = yield* nextTurn(childThreadId);
        const sidebar = yield* follow("threads.sidebar", {});
        const row = (is: (row: SidebarRow) => boolean) =>
          sidebar
            .waitFor((item) => item.row?.threadId === threadId && is(item.row))
            .pipe(Effect.map(({ item }) => item.row));
        const waits = row(({ waitingSince }) => waitingSince !== undefined);
        yield* complete(turn);
        const first = yield* waits;
        yield* complete(child.turn);
        const woken = yield* nextTurn(threadId);
        yield* row(({ working }) => working);
        yield* invoke("scripted.background", { turn: woken.turn, tasks: [SUITE] });
        yield* Effect.promise(() => agent.call("threads_awaitBackground", { taskIds: ["suite"] }));
        yield* complete(woken.turn);
        const again = yield* waits;
        return { first: first?.waitingSince, again: again?.waitingSince };
      }),
    );

    expect(result).toEqual({ first: expect.any(String), again: result.first });
  });

  it("ends one task and leaves the rest running", SLOW, async () => {
    const { threadId, turn } = await turnWith("Check it");
    const left = await run(
      Effect.gen(function* () {
        const thread = yield* watchThread(threadId);
        const tasksLeft = (count: number) =>
          thread
            .waitFor(
              event(
                "provider-thread.updated",
                ({ pendingBackgroundTasks }) => pendingBackgroundTasks?.length === count,
              ),
            )
            .pipe(
              Effect.map(({ item }) =>
                item.event?.payload.pendingBackgroundTasks?.map(({ taskId }) => taskId),
              ),
            );
        const shell = yield* follow("threads.shell", {});
        yield* invoke("scripted.background", { turn, tasks: [SUITE, SERVER] });
        yield* complete(turn);
        yield* shell.waitFor(threadStatus(threadId, "completed"));
        yield* invoke("threads.stopBackground", { threadId, taskId: "server" });
        return yield* tasksLeft(1);
      }),
    );
    const gone = await run(
      refusalOf(invoke("threads.stopBackground", { threadId, taskId: "server" })),
    );

    expect(left).toEqual(["suite"]);
    expect(gone).toContain("It is no longer running.");
  });

  it("shows the last lines a running command printed, until it ends", SLOW, async () => {
    const { threadId, turn } = await turnWith("Check it");
    const print = (lines: number, completed = false) =>
      invoke("scripted.tool", {
        turn,
        itemId: "suite",
        command: "vp test",
        output: Array.from({ length: lines }, (_, at) => `\u001b[32mok ${at + 1}\u001b[0m\n`).join(
          "",
        ),
        completed,
      });
    const result = await run(
      Effect.gen(function* () {
        const thread = yield* watchThread(threadId);
        yield* print(2);
        const itemId = (yield* thread.waitFor(
          event("turn-item.updated", ({ type }) => type === "command_execution"),
        )).item.event?.payload.id;
        const output = yield* follow("threads.commandOutput", { threadId, itemId });
        const first = (yield* output.next).item;
        yield* print(12);
        const more = (yield* output.next).item;
        yield* print(12, true);
        return { first, more, ended: (yield* output.next).item };
      }),
    );

    const tail = "ok 5\nok 6\nok 7\nok 8\nok 9\nok 10\nok 11\nok 12";
    expect(result).toEqual({
      first: { text: "ok 1\nok 2", running: true },
      more: { text: tail, running: true },
      ended: { text: tail, running: false },
    });
  });

  it("leaves the thread done when its agent waits on nothing, and still stops", SLOW, async () => {
    const { threadId, turn, runId } = await turnWith("Start it");
    const result = await run(
      Effect.gen(function* () {
        const shell = yield* follow("threads.shell", {});
        const thread = yield* watchThread(threadId);
        yield* invoke("scripted.background", { turn, tasks: [SERVER] });
        yield* complete(turn);
        const done = yield* shell.waitFor(threadStatus(threadId, "completed"));
        const stopped = yield* invoke("threads.interrupt", { threadId });
        yield* thread.waitFor(
          event(
            "provider-thread.updated",
            ({ pendingBackgroundTasks }) => pendingBackgroundTasks?.length === 0,
          ),
        );
        return { done: done.item.thread?.status, stopped };
      }),
    );

    expect(result).toEqual({
      done: "completed",
      stopped: { threadId, runId, status: "interrupt_requested" },
    });
  });
});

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

describe("a thread's title", IN_ORDER, () => {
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
          const { item: seeded } = yield* sidebar.waitFor(rowTitled(threadId, seed));
          const { prompt } = yield* answerTitle({ title: "README cleanup" });
          yield* shell.waitFor(titled(threadId, "README cleanup"));
          const { item: named } = yield* sidebar.waitFor(rowTitled(threadId, "README cleanup"));
          yield* endTurn(threadId);
          const page = yield* invoke<{
            threads: ReadonlyArray<{ threadId: string; title: string }>;
          }>("threads.list", { limit: 100 });
          const detail = yield* invoke<{ thread: { title: string } }>("threads.read", { threadId });
          return {
            asked: prompt.includes("Tidy up the README"),
            titling: [seeded.row?.titling, named.row?.titling],
            listed: page.threads.find((thread) => thread.threadId === threadId)?.title,
            read: detail.thread.title,
          };
        }).pipe(Effect.ensuring(Effect.ignore(holdTitles(false)))),
      );
      expect(result).toEqual({
        asked: true,
        titling: [true, undefined],
        listed: "README cleanup",
        read: "README cleanup",
      });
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
          const failure = Effect.gen(function* () {
            const { rows } = (yield* (yield* follow("threads.sidebar", {})).next).item as {
              readonly rows: ReadonlyArray<{
                readonly threadId: string;
                readonly titleFailure?: { readonly reason: string };
              }>;
            };
            return rows.find((row) => row.threadId === threadId)?.titleFailure?.reason;
          });
          const failed = yield* failure;
          const sidebar = yield* follow("threads.sidebar", {});
          yield* sidebar.waitFor((item) => item.kind === "snapshot");
          yield* invoke("threads.rename", { threadId, regenerate: true });
          yield* sidebar.waitFor(rowTitling(threadId, true));
          yield* answerTitle({ title: "Config loader rename" });
          yield* sidebar.waitFor(rowTitling(threadId, false));
          yield* shell.waitFor(titled(threadId, "Config loader rename"));
          const written = yield* failure;
          const neither = yield* refusalOf(invoke("threads.rename", { threadId }));
          yield* endTurn(threadId);
          return {
            seed: seed.thread?.title,
            kept: kept.thread?.title,
            failed,
            written,
            neither,
          };
        }).pipe(Effect.ensuring(Effect.ignore(holdTitles(false)))),
      );
      expect(result).toEqual({
        seed: "Count the TODOs",
        kept: "My loader pass",
        failed: expect.stringContaining("usage limit reached"),
        written: undefined,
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
