import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { invoke, start, why } from "./scripted-kernel.ts";
import type { Item } from "./threads-kernel.ts";

const FIXTURE = NodeURL.fileURLToPath(new URL("./fixtures/fake-claude-tasks", import.meta.url));

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  kernel = await start("claude-background-", {
    PATH: `${FIXTURE}${NodePath.delimiter}${process.env.PATH ?? ""}`,
  });
});

afterAll(async () => {
  await kernel?.stop();
});

const backgroundOf = (item: Item) =>
  item.kind === "event" && item.event?.type === "provider-thread.updated"
    ? (item.event.payload.pendingBackgroundTasks ?? []).map(({ taskId }) => taskId)
    : undefined;

const claudeThread = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  yield* client["extension.watch"]().pipe(
    Stream.filter((event) =>
      event._tag === "Snapshot"
        ? event.extensions.some(({ id, state }) => id === "agent-claude" && state === "active")
        : event._tag !== "Removed" &&
          event.status.id === "agent-claude" &&
          event.status.state === "active",
    ),
    Stream.runHead,
  );
  yield* invoke("agent-claude.refresh", {});
  const project = NodePath.join(kernel.home, "unblock");
  NodeFS.mkdirSync(project, { recursive: true });
  const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
    folder: project,
    modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
    accessMode: "full-access",
  });
  return threadId;
});

it(
  "asks Claude to stop the one shell named, then ends the rest with the thread",
  { timeout: 60_000 },
  async () => {
    const seen = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const threadId = yield* claudeThread;
        const rosters = yield* Queue.unbounded<string>();
        yield* client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
          Stream.runForEach(({ item }) => {
            // `threads.thread` declares these items' Schemas.
            const tasks = backgroundOf(item as Item);
            return tasks === undefined
              ? Effect.void
              : Queue.offer(rosters, tasks.toSorted().join(" and "));
          }),
          Effect.forkScoped,
        );
        const left = (tasks: string) =>
          Queue.take(rosters).pipe(Effect.repeat({ until: (roster) => roster === tasks }));
        yield* invoke("threads.send", { threadId, text: "Start both" });
        yield* left("server and suite");
        yield* invoke("threads.wait", { threadId, timeoutSeconds: 30 });
        yield* invoke("threads.stopBackground", { threadId, taskId: "server" });
        const one = yield* left("suite");
        const again = yield* why(invoke("threads.stopBackground", { threadId, taskId: "server" }));
        yield* invoke("threads.interrupt", { threadId });
        return { one, again, none: yield* left("") };
      }),
    );
    expect(seen).toEqual({
      one: "suite",
      again: expect.stringContaining("It is no longer running."),
      none: "",
    });
  },
);

interface Subagents {
  readonly subagents: ReadonlyArray<{
    readonly id: string;
    readonly parentNodeId: string;
    readonly childThreadId: string;
    readonly title: string;
    readonly status: string;
    readonly stoppable: boolean;
  }>;
}

it(
  "stops a subagent Claude runs itself while the run that started it goes on",
  { timeout: 60_000 },
  async () => {
    const seen = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const threadId = yield* claudeThread;
        const follow = (followed: string) =>
          Effect.gen(function* () {
            const changes = yield* Queue.unbounded<Subagents["subagents"][number]>();
            yield* client["stream.subscribe"]({
              id: "threads.subagents",
              input: { threadId: followed },
            }).pipe(
              Stream.runForEach(({ item }) =>
                // `threads.subagents` declares this item's Schema.
                Queue.offerAll(changes, (item as Subagents).subagents),
              ),
              Effect.forkScoped,
            );
            return (status: string, title = "Audit the parser") =>
              Queue.take(changes).pipe(
                Effect.repeat({ until: (each) => each.status === status && each.title === title }),
              );
          });
        const next = yield* follow(threadId);
        yield* invoke("threads.send", { threadId, text: "Ask a subagent" });
        const working = yield* next("running");
        const nested = yield* next("running", "Check the lexer");
        const nextOfIts = yield* follow(working.childThreadId);
        const itsOwn = yield* nextOfIts("running", "Check the lexer");
        const lineage = yield* invoke<Subagents>("threads.lineage", {
          threadId: working.childThreadId,
        });
        yield* invoke("threads.stopBackground", { threadId, taskId: working.id });
        const stopped = yield* next("cancelled");
        const itsOwnEnded = yield* nextOfIts("cancelled", "Check the lexer");
        const waited = yield* invoke<{ status: string }>("threads.wait", {
          threadId,
          timeoutSeconds: 30,
        });
        const again = yield* why(
          invoke("threads.stopBackground", { threadId, taskId: working.id }),
        );
        return {
          working,
          nested,
          itsOwn,
          itsOwnEnded,
          started: lineage.subagents.map(({ title }) => title),
          stopped,
          run: waited.status,
          again,
        };
      }),
    );
    expect(seen).toMatchObject({
      working: { stoppable: true },
      nested: { parentNodeId: seen.working.id },
      itsOwn: { id: seen.nested.id },
      itsOwnEnded: { id: seen.nested.id },
      started: ["Check the lexer"],
      stopped: { id: seen.working.id, stoppable: false },
      run: "completed",
      again: expect.stringContaining("It is no longer running."),
    });
  },
);
