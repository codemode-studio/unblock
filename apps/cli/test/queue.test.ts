import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { StreamItem } from "@unblock/contracts/stream";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { connect } from "./http-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 60_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const folder = () => NodePath.join(home, "project");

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

const active = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  yield* client["extension.watch"]().pipe(
    Stream.scan(
      (): ReadonlyMap<string, ExtensionStatus> => new Map(),
      (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      },
    ),
    Stream.drop(1),
    Stream.filter(
      (all) => all.get("threads")?.state === "active" && all.get("scripted")?.state === "active",
    ),
    Stream.runHead,
  );
});

const invoke = <A>(id: string, input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error._tag,
  );

interface Event {
  readonly type: string;
  readonly payload: {
    readonly id?: string;
    readonly status?: string;
    readonly role?: string;
    readonly text?: string;
    readonly queueHeld?: boolean;
  };
}

/** Keeps the events of `threads.thread` as they arrive, so a test can wait for one. */
const watchThread = (threadId: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StreamItem>();
    const ready = yield* Deferred.make<void>();
    yield* client["stream.subscribe"]({
      id: "threads.thread",
      input: { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true },
    }).pipe(
      Stream.runForEach((item) =>
        Effect.andThen(Queue.offer(items, item), Deferred.succeed(ready, undefined)),
      ),
      Effect.ensuring(Deferred.succeed(ready, undefined)),
      Effect.forkScoped,
    );
    yield* Deferred.await(ready);
    const seen: Array<Event> = [];
    const waitFor = (predicate: (event: Event) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          // `threads.thread` declares this item's Schema.
          const { item } = (yield* Queue.take(items)) as { item: { kind: string; event?: Event } };
          if (item.kind !== "event" || item.event === undefined) continue;
          seen.push(item.event);
          if (predicate(item.event)) return item.event;
        }
      });
    return { seen, waitFor };
  });

const runUpdated =
  (runId: string, matches: (payload: Event["payload"]) => boolean) => (event: Event) =>
    event.type === "run.updated" && event.payload.id === runId && matches(event.payload);
const ended = (runId: string) =>
  runUpdated(runId, (payload) =>
    ["completed", "failed", "interrupted", "cancelled"].includes(payload.status ?? ""),
  );

const scripted = { instanceId: "scripted", model: "scripted-model" };
const createThread = Effect.map(
  Effect.suspend(() =>
    invoke<{ threadId: string }>("threads.create", {
      folder: folder(),
      modelSelection: scripted,
      accessMode: "full-access",
    }),
  ),
  ({ threadId }) => threadId,
);
const send = (threadId: string, text: string, mode?: string) =>
  invoke<{ runId: string; delivery: string }>("threads.send", {
    threadId,
    text,
    ...(mode === undefined ? {} : { mode }),
  });
const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    text: string;
    mcp?: { url: string; authorization: string };
  }>("scripted.next-turn", { threadId });
const complete = (turn: number) => invoke("scripted.complete", { turn });

interface Listed {
  readonly paused: boolean;
  readonly messages: ReadonlyArray<{ runId: string; text: string; truncated: boolean }>;
  readonly nextCursor: number | null;
}
const queueOf = (threadId: string, page: object = {}) =>
  Effect.map(invoke<Listed>("threads.queue", { threadId, ...page }), (listed) => ({
    paused: listed.paused,
    texts: listed.messages.map((message) => message.text),
    nextCursor: listed.nextCursor,
  }));

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "queue-"));
  NodeFS.mkdirSync(folder());
  const target = NodePath.join(extensions(), "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  await run(active);
});

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("a thread's queue", () => {
  it(
    "edits, moves, cancels, steers with, starts and resumes queued messages, and the agent gets them in that order",
    SLOW,
    async () => {
      const first = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          yield* send(threadId, "Start");
          return { threadId, ...(yield* nextTurn(threadId)) };
        }),
      );
      const { threadId } = first;
      if (first.mcp === undefined) throw new Error("No MCP session.");
      const agent = await connect(first.mcp.url, first.mcp.authorization);

      const result = await run(
        Effect.gen(function* () {
          const thread = yield* watchThread(threadId);
          const [a, b, c, d] = yield* Effect.forEach(["A", "B", "C", "D"], (text) =>
            send(threadId, text, "queue"),
          );
          if (a === undefined || b === undefined || c === undefined || d === undefined) {
            throw new Error("A send was lost.");
          }
          const queued = yield* queueOf(threadId);
          const firstPage = yield* queueOf(threadId, { limit: 3 });
          const secondPage = yield* queueOf(threadId, { limit: 3, cursor: 3 });

          yield* invoke("threads.editQueued", { threadId, runId: b.runId, text: "B edited" });
          const edited = yield* thread.waitFor(
            (event) =>
              event.type === "message.updated" &&
              event.payload.role === "user" &&
              event.payload.text === "B edited",
          );
          const ownEdit = yield* Effect.promise(() =>
            agent.call("threads_editQueued", { runId: c.runId, text: "Mine" }),
          );
          const ownStart = yield* Effect.promise(() => agent.call("threads_startQueued", {}));
          const ownMove = yield* Effect.promise(() =>
            agent.call("threads_moveQueued", { runId: d.runId, beforeRunId: a.runId }),
          );
          yield* thread.waitFor(runUpdated(d.runId, (payload) => payload.status === "queued"));
          const moved = yield* queueOf(threadId);
          yield* invoke("threads.cancelQueued", { threadId, runId: a.runId });
          yield* thread.waitFor(runUpdated(a.runId, (payload) => payload.status === "cancelled"));
          const unknown = yield* why(invoke("threads.cancelQueued", { threadId, runId: a.runId }));

          yield* invoke("threads.steerQueued", { threadId, runId: d.runId });
          const steer = yield* invoke<{ runId: string; text: string }>("scripted.next-steer", {});
          const afterSteer = yield* queueOf(threadId);

          yield* invoke("threads.interrupt", { threadId, holdQueue: true });
          yield* thread.waitFor(runUpdated(b.runId, (payload) => payload.queueHeld === true));
          yield* thread.waitFor(ended(first.runId));
          const paused = yield* queueOf(threadId);

          yield* invoke("threads.startQueued", { threadId, runId: c.runId });
          const third = yield* nextTurn(threadId);
          const whileC = yield* queueOf(threadId);
          yield* invoke("threads.interrupt", { threadId, holdQueue: true });
          yield* thread.waitFor(ended(third.runId));
          const pausedAgain = yield* queueOf(threadId);

          yield* invoke("threads.startQueued", { threadId });
          yield* thread.waitFor(runUpdated(b.runId, (payload) => payload.queueHeld === false));
          const fourth = yield* nextTurn(threadId);
          yield* complete(fourth.turn);
          yield* thread.waitFor(ended(fourth.runId));

          return {
            queued,
            pages: [firstPage, secondPage],
            edited: edited.payload.text,
            ownEdit,
            ownMove: ownMove.isError ?? false,
            moved: moved.texts,
            unknown,
            steer: { text: steer.text, intoFirst: steer.runId === first.runId },
            afterSteer: afterSteer.texts,
            paused,
            ownStart,
            whileC,
            pausedAgain,
            turns: [first.text, third.text, fourth.text],
            ranAsQueued: [third.runId === c.runId, fourth.runId === b.runId],
            empty: yield* queueOf(threadId),
          };
        }),
      );

      expect(result).toEqual({
        queued: { paused: false, texts: ["A", "B", "C", "D"], nextCursor: null },
        pages: [
          { paused: false, texts: ["A", "B", "C"], nextCursor: 3 },
          { paused: false, texts: ["D"], nextCursor: null },
        ],
        edited: "B edited",
        ownEdit: {
          isError: true,
          text: expect.stringContaining("A thread's agent cannot edit the queue of its own thread"),
        },
        ownMove: false,
        moved: ["D", "A", "B edited", "C"],
        unknown: expect.stringContaining("is not queued"),
        steer: { text: "D", intoFirst: true },
        afterSteer: ["B edited", "C"],
        paused: { paused: true, texts: ["B edited", "C"], nextCursor: null },
        ownStart: {
          isError: true,
          text: expect.stringContaining(
            "A thread's agent cannot start or resume the queue of its own thread",
          ),
        },
        whileC: { paused: false, texts: ["B edited"], nextCursor: null },
        pausedAgain: { paused: true, texts: ["B edited"], nextCursor: null },
        turns: ["Start", "C", "B edited"],
        ranAsQueued: [true, true],
        empty: { paused: false, texts: [], nextCursor: null },
      });
    },
  );

  it(
    "lists a held message on the agent the thread switched to, which then takes it",
    SLOW,
    async () => {
      const other = { instanceId: "scripted-other", model: "other-model" };
      const result = await run(
        Effect.gen(function* () {
          const threadId = yield* createThread;
          const thread = yield* watchThread(threadId);
          yield* send(threadId, "Start");
          const first = yield* nextTurn(threadId);
          const queued = yield* send(threadId, "After the switch", "queue");
          yield* invoke("threads.interrupt", { threadId, holdQueue: true });
          yield* thread.waitFor(ended(first.runId));
          yield* invoke("scripted.offer-other", {});
          yield* invoke("threads.setModel", { threadId, modelSelection: other });
          const listed = yield* invoke<{
            messages: ReadonlyArray<{ modelSelection: { instanceId: string; model: string } }>;
          }>("threads.queue", { threadId });
          yield* invoke("threads.startQueued", { threadId });
          const turn = yield* invoke<{ runId: string; instanceId: string; model: string }>(
            "scripted.next-turn",
            { threadId },
          );
          return {
            listed: listed.messages.map((message) => message.modelSelection),
            ran: {
              same: turn.runId === queued.runId,
              instanceId: turn.instanceId,
              model: turn.model,
            },
          };
        }),
      );

      expect(result).toEqual({
        listed: [other],
        ran: { same: true, instanceId: "scripted-other", model: "other-model" },
      });
    },
  );

  it("runs a message sent to another agent during a run once that run ends", SLOW, async () => {
    const other = { instanceId: "scripted-other", model: "other-model" };
    const result = await run(
      Effect.gen(function* () {
        const threadId = yield* createThread;
        yield* invoke("scripted.offer-other", {});
        yield* send(threadId, "Start");
        const first = yield* nextTurn(threadId);
        const refused = yield* why(invoke("threads.setModel", { threadId, modelSelection: other }));
        const queued = yield* invoke<{ delivery: string; runId: string }>("threads.send", {
          threadId,
          text: "Take over",
          mode: "queue",
          modelSelection: other,
        });
        yield* complete(first.turn);
        const turn = yield* invoke<{ runId: string; instanceId: string; model: string }>(
          "scripted.next-turn",
          { threadId },
        );
        return {
          refused: refused.includes("active turn"),
          delivery: queued.delivery,
          ran: {
            same: turn.runId === queued.runId,
            instanceId: turn.instanceId,
            model: turn.model,
          },
        };
      }),
    );
    expect(result).toEqual({
      refused: true,
      delivery: "queued",
      ran: { same: true, ...other },
    });
  });

  it("refuses to change the queue of a settled thread", SLOW, async () => {
    const result = await run(
      Effect.gen(function* () {
        const threadId = yield* createThread;
        yield* send(threadId, "Finish");
        const turn = yield* nextTurn(threadId);
        yield* complete(turn.turn);
        yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
        yield* invoke("threads.settle", { threadId });
        return {
          threadId,
          edit: yield* why(
            invoke("threads.editQueued", { threadId, runId: turn.runId, text: "Again" }),
          ),
          resume: yield* why(invoke("threads.startQueued", { threadId })),
        };
      }),
    );
    const settled = `Thread ${result.threadId} is settled, so it has no queue to change; threads.unsettle brings it back.`;
    expect(result).toEqual({ threadId: result.threadId, edit: settled, resume: settled });
  });
});
