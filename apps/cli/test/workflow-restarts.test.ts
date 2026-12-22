import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { invoke, repository } from "./scripted-kernel.ts";
import {
  SLOW,
  home,
  kernel,
  space,
  log,
  logged,
  install,
  startKernel,
  stopKernel,
  run,
  until,
  ready,
  untilRun,
  start,
  get,
  counted,
  countOf,
  useWorkflowKernel,
} from "./workflows-kernel.ts";

/** Kills the kernel by the PID it started with, as a crash ends it, waited for until it is gone. */
const killKernel = async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill("SIGKILL");
  await exited;
};

/** Waits, on the thread's own stream, until its agent's turn is stored as running, which a restart continues. */
const turnRunning = (threadId: string) =>
  Effect.flatMap(KernelClient.KernelClient, (client) =>
    client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.filter(({ item }) => {
        // `threads.thread` declares these items' Schemas.
        const each = item as
          | { kind: "snapshot"; projection: { providerTurns: ReadonlyArray<{ status: string }> } }
          | { kind: "event"; event: { type: string; payload: { status?: string } } }
          | { kind: "other" };
        return each.kind === "snapshot"
          ? each.projection.providerTurns.some((turn) => turn.status === "running")
          : each.kind === "event" &&
              each.event.type === "provider-turn.updated" &&
              each.event.payload.status === "running";
      }),
      Stream.runHead,
    ),
  );

const ACTIVE_RUN = new Set(["queued", "preparing", "starting", "running"]);

const threadEnded = (threadId: string) =>
  Effect.flatMap(KernelClient.KernelClient, (client) => {
    const runs = new Map<string, { readonly ordinal: number; readonly status: string }>();
    return client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.map(({ item }) => {
        const each = item as
          | {
              kind: "snapshot";
              projection: {
                runs: ReadonlyArray<{ id: string; ordinal: number; status: string }>;
              };
            }
          | {
              kind: "event";
              event: {
                type: string;
                payload: { id?: string; ordinal?: number; status?: string };
              };
            }
          | { kind: "other" };
        if (each.kind === "snapshot") {
          for (const one of each.projection.runs) runs.set(one.id, one);
        } else if (
          each.kind === "event" &&
          each.event.type === "run.updated" &&
          each.event.payload.id !== undefined &&
          each.event.payload.ordinal !== undefined &&
          each.event.payload.status !== undefined
        ) {
          runs.set(each.event.payload.id, {
            ordinal: each.event.payload.ordinal,
            status: each.event.payload.status,
          });
        }
        const latest = [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal).at(-1);
        return latest !== undefined && !ACTIVE_RUN.has(latest.status) ? latest.status : undefined;
      }),
      Stream.filter((status): status is string => status !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

const engineStops = (stopped: Promise<string>) => Effect.promise(() => stopped);

const engine = Effect.map(
  invoke<{ engine: string; workflows: ReadonlyArray<{ name: string }> }>("workflows.list", {}),
  (out) => out.engine,
);

describe("workflows across a kernel's restarts", () => {
  useWorkflowKernel();

  it(
    "continues a run after un stop from the step it was on, without running a finished step again",
    SLOW,
    async () => {
      const runId = await run(
        Effect.gen(function* () {
          const started = yield* start("steps", { counter: counted("steps") });
          yield* untilRun(started, (each) => each.status === "waiting" && each.detail === "go");
          return started;
        }),
      );
      expect(countOf("steps")).toEqual(["first"]);

      await stopKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const stopped = logged("Stopped the workflow engine");
          yield* invoke("workflows.signal", { runId, wait: "go", value: "go" });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          yield* engineStops(stopped);
          return { done, steps: (yield* get(runId)).steps, engine: yield* engine };
        }),
      );
      expect(result.done).toMatchObject({ title: "Counted steps", result: "go then second" });
      expect(
        result.steps.map((step) => [step.name, step.kind, step.status, step.attempts]),
      ).toEqual([
        ["first", "step", "completed", 1],
        ["go", "wait", "completed", 1],
        ["nap", "sleep", "completed", 1],
        ["second", "step", "completed", 1],
      ]);
      expect(countOf("steps")).toEqual(["first", "second"]);
      expect(result.engine).toBe("idle");
    },
  );

  it(
    "stops within 15 seconds while a long step runs, closing the engine before its database",
    SLOW,
    async () => {
      const runId = await run(
        Effect.gen(function* () {
          const started = yield* start("slow", {});
          yield* untilRun(started, (each) => each.title === "Working");
          return started;
        }),
      );
      await stopKernel(15_000);
      const stopping = log.filter(
        (line) =>
          line.includes("PersistenceError") ||
          line.includes("Could not release shards") ||
          line.includes("Shard lock storage is unhealthy"),
      );
      await startKernel();
      await run(
        Effect.gen(function* () {
          yield* ready;
          yield* invoke("workflows.cancel", { runId });
          yield* untilRun(runId, (each) => each.status === "cancelled");
        }),
      );
      expect(stopping).toEqual([]);
    },
  );

  it(
    "closes the engine while runs wait only for a person or a deadline, and opens it again for them",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const closedForQuestion = logged("Stopped the workflow engine");
          const asked = yield* start("asks", { counter: counted("closed") });
          yield* engineStops(closedForQuestion);
          const whileAsking = yield* engine;
          const reopened = logged("Started the workflow engine");
          yield* invoke("workflows.answer", { runId: asked, name: "approve", choice: "yes" });
          const reopenedLine = yield* Effect.promise(() => reopened);
          const answered = yield* untilRun(asked, (each) => each.status === "completed");

          const closedForSleep = logged("Stopped the workflow engine");
          const napping = yield* start("naps", { counter: counted("naps") });
          yield* engineStops(closedForSleep);
          const whileSleeping = yield* engine;
          const woke = yield* untilRun(napping, (each) => each.status === "completed");
          return { whileAsking, reopenedLine, answered, whileSleeping, woke };
        }),
      );
      expect(result.reopenedLine).not.toMatch(/command=|caller=/);
      expect(result.whileAsking).toBe("idle");
      expect(result.answered.result).toBe("yes");
      expect(result.whileSleeping).toBe("idle");
      expect(result.woke.result).toBe("woke");
    },
  );

  it(
    "keeps a question across un stop, and ends a run whose body breaks or returns the wrong shape",
    SLOW,
    async () => {
      const asked = await run(
        Effect.gen(function* () {
          const runId = yield* start("asks", { counter: counted("asked-across") });
          yield* untilRun(runId, (each) => each.detail === "approve");
          const broke = yield* start("throws", {});
          const wrongShape = yield* start("wrong", {});
          return {
            runId,
            broke: yield* untilRun(
              broke,
              (each) => each.status !== "running" && each.status !== "waiting",
            ),
            wrongShape: yield* untilRun(
              wrongShape,
              (each) => each.status !== "running" && each.status !== "waiting",
            ),
          };
        }),
      );
      await stopKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const { questions } = yield* get(asked.runId);
          yield* invoke("workflows.answer", { runId: asked.runId, name: "approve", choice: "yes" });
          return {
            questions,
            done: yield* untilRun(asked.runId, (each) => each.status === "completed"),
          };
        }),
      );
      expect(asked.broke).toMatchObject({ status: "paused", detail: "the body broke" });
      expect(asked.wrongShape).toMatchObject({
        status: "paused",
        detail: expect.stringContaining(
          "The run's result does not fit its returns: Expected number",
        ),
      });
      expect(result.questions.map((question) => question.name)).toEqual(["approve"]);
      expect(result.done.result).toBe("yes");
    },
  );

  it(
    "resends an agent step after each of three stops with thread continuation off, cancels the active turn and respects a person's Stop",
    { timeout: 300_000 },
    async () => {
      const id = "threads.continueAfterRestart";
      onTestFinished(async () => {
        await run(invoke("settings.reset", { id }));
      });
      const { runId, threadId, cancelled, cancelledThread } = await run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id, value: false });
          const folder = repository(NodePath.join(home, "bot-box"));
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder,
          });
          const first = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: first });
          const [step] = (yield* get(first)).steps;
          const second = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: second });
          const [cancelledStep] = (yield* get(second)).steps;
          return {
            runId: first,
            threadId: step?.threadId ?? "",
            cancelled: second,
            cancelledThread: cancelledStep?.threadId ?? "",
          };
        }),
      );
      await stopKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const turn = yield* invoke<{ turn: number; text: string; runId: string }>(
            "scripted.next-turn",
            { threadId },
          );
          yield* invoke("scripted.next-turn", { threadId: cancelledThread });
          yield* invoke("workflows.cancel", { runId: cancelled });
          yield* untilRun(cancelled, (each) => each.status === "cancelled");
          const stoppedAgain = yield* invoke<{ status: string }>("threads.wait", {
            threadId: cancelledThread,
            timeoutSeconds: 60,
          });
          return { turn, stoppedAgain: stoppedAgain.status };
        }),
      );
      const restartAndTake = async () => {
        await stopKernel();
        await startKernel();
        return run(
          Effect.gen(function* () {
            yield* ready;
            return yield* invoke<{ turn: number; text: string; runId: string }>(
              "scripted.next-turn",
              { threadId },
            );
          }),
        );
      };
      const second = await restartAndTake();
      const turn = await restartAndTake();
      const resent = [result.turn, second, turn];
      const ended = await run(
        Effect.gen(function* () {
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "answer",
            text: "Reviewed after a restart.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          const steps = (yield* get(runId)).steps;

          const { recentRuns } = yield* invoke<{ recentRuns: ReadonlyArray<{ runId: string }> }>(
            "threads.read",
            { threadId, runLimit: 10 },
          );
          const stopped = yield* start("agent", { project: NodePath.join(home, "bot-box") });
          yield* invoke("scripted.next-turn", { workflowRunId: stopped });
          const [step] = (yield* get(stopped)).steps;
          yield* invoke("threads.interrupt", { threadId: step?.threadId ?? "" });
          const paused = yield* untilRun(stopped, (each) => each.status === "paused");
          yield* invoke("workflows.cancel", { runId: stopped });
          return { done, steps, paused, recentRuns };
        }),
      );
      for (const each of resent) {
        expect(each.text).toMatch(/cut off when Unblock restarted.*Review what changed\./s);
      }
      expect(new Set(resent.map((each) => each.runId)).size).toBe(3);
      expect(ended.recentRuns.map((each) => each.runId)).toEqual([
        turn.runId,
        second.runId,
        result.turn.runId,
        expect.any(String),
      ]);
      expect(result.stoppedAgain).toBe("interrupted");
      expect(ended.done.result).toBe("Reviewed after a restart.");
      expect(ended.steps.map((step) => step.threadId)).toEqual([threadId]);
      expect(ended.paused.detail).toContain("interrupted");
    },
  );

  it(
    "follows completed and cancelled agent steps across thread continuations after a crash",
    { timeout: 180_000 },
    async () => {
      const { runId, threadId, cancelled, cancelledThread } = await run(
        Effect.gen(function* () {
          const folder = repository(NodePath.join(home, "configs"));
          const { project } = yield* invoke<{ project: { id: string } }>("projects.add", {
            folder,
          });
          const started = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: started });
          const [step] = (yield* get(started)).steps;
          const stepThread = step?.threadId ?? "";
          yield* turnRunning(stepThread);
          const other = yield* start("agent", { project: project.id });
          yield* invoke("scripted.next-turn", { workflowRunId: other });
          const otherThread = (yield* get(other)).steps[0]?.threadId ?? "";
          yield* turnRunning(otherThread);
          return {
            runId: started,
            threadId: stepThread,
            cancelled: other,
            cancelledThread: otherThread,
          };
        }),
      );
      await killKernel();
      await startKernel();
      const result = await run(
        Effect.gen(function* () {
          yield* ready;
          const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
            threadId,
          });
          const resumed = yield* invoke<{ text: string }>("scripted.next-turn", {
            threadId: cancelledThread,
          });
          yield* turnRunning(cancelledThread);
          yield* invoke("workflows.cancel", { runId: cancelled });
          yield* untilRun(cancelled, (each) => each.status === "cancelled");
          const stopped = yield* threadEnded(cancelledThread);
          yield* invoke("scripted.text", {
            turn: turn.turn,
            itemId: "answer",
            text: "Reviewed after a crash.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          const done = yield* untilRun(runId, (each) => each.status === "completed");
          const read = yield* invoke<{ recentRuns: ReadonlyArray<{ status: string }> }>(
            "threads.read",
            { threadId, runLimit: 10 },
          );
          return { resumed, stopped, turn, done, runs: read.recentRuns.map((each) => each.status) };
        }),
      );
      expect(result.resumed.text).toContain("Continue where you left off.");
      expect(result.stopped).toBe("interrupted");
      expect(result.turn.text).toContain("Continue where you left off.");
      expect(result.done.result).toBe("Reviewed after a crash.");
      expect(result.runs).toHaveLength(2);
      expect(result.runs[0]).toBe("completed");
    },
  );
});

describe("workflow engine reload", () => {
  useWorkflowKernel();

  it(
    "restarts the engine under runs that call into it, and un stop returns while they do",
    { timeout: 240_000 },
    async () => {
      onTestFinished(() => {
        for (const index of [0, 1, 2]) {
          NodeFS.writeFileSync(`${counted(`relay-${index}`)}.stop`, "");
        }
      });
      const { target, relays } = await run(
        Effect.gen(function* () {
          const waiting = yield* start("steps", { counter: counted("relay-target") });
          yield* untilRun(waiting, (each) => each.detail === "go");
          const relaying = logged("Command started", "scripted.call");
          const started = yield* Effect.all(
            [0, 1, 2].map((index) =>
              start("relay", { counter: counted(`relay-${index}`), runId: waiting }),
            ),
          );
          yield* Effect.promise(() => relaying);
          const parked = NodePath.join(home, "parked-relay");
          const closed = logged("Stopped the workflow engine");
          NodeFS.renameSync(space("workflow-fixture"), parked);
          yield* Effect.gen(function* () {
            yield* until((all) => !all.has("workflow-fixture"));
            yield* engineStops(closed);
            NodeFS.rmSync(parked, { recursive: true, force: true });
            const again = logged("Command started", "scripted.call");
            install("workflow-fixture");
            yield* ready;
            yield* Effect.promise(() => again);
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                NodeFS.rmSync(parked, { recursive: true, force: true });
                if (
                  !NodeFS.existsSync(NodePath.join(space("workflow-fixture"), "extension.json"))
                ) {
                  install("workflow-fixture");
                  yield* Effect.ignore(ready);
                }
              }),
            ),
          );
          return { target: waiting, relays: started };
        }),
      );

      await stopKernel();
      await startKernel();
      const ended = await run(
        Effect.gen(function* () {
          yield* ready;
          for (const index of [0, 1, 2])
            NodeFS.writeFileSync(`${counted(`relay-${index}`)}.stop`, "");
          const done = yield* Effect.all(
            relays.map((runId) => untilRun(runId, (each) => each.status === "completed")),
          );
          yield* invoke("workflows.cancel", { runId: target });
          return done;
        }),
      );
      expect(ended.map((each) => each.status)).toEqual(["completed", "completed", "completed"]);
    },
  );
});
