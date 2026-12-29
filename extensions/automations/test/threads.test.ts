import { CallNotSent } from "@unblock/contracts/link";
import { Calls } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { RunFailed } from "../src/engine.ts";
import { Automation } from "../src/model.ts";
import * as Threads from "../src/threads.ts";

const STILL_WORKING = new Set(["preparing", "queued", "starting", "running"]);

interface Thread {
  readonly sequence: number;
  readonly status: string;
  readonly latestRunId: string;
  readonly runs: Readonly<Record<string, string>>;
  readonly pendingRequestIds: ReadonlyArray<string>;
  readonly resultRun?: { readonly runId: string; readonly status: string };
  readonly items?: ReadonlyArray<{ type: string; runId: string | null; text: string | null }>;
}

const WaitInput = Schema.Struct({
  timeoutSeconds: Schema.Number,
  afterSequence: Schema.optional(Schema.Number),
  runId: Schema.optional(Schema.String),
});

const answer = (each: Thread, timedOut: boolean) => ({
  status: each.status,
  timedOut,
  runId: each.latestRunId,
  pendingRequestIds: each.pendingRequestIds,
  sequence: each.sequence,
});

const notFound = (id: string) =>
  new Calls.CallFailed({ id, error: "CommandNotFound", reason: `No command named ${id}.` });

/** `threads` as its commands answer, which a test changes, unloads and loads again. */
const fakeThreads = (first: Thread) =>
  Effect.gen(function* () {
    const listed = yield* SubscriptionRef.make(true);
    const thread = yield* SubscriptionRef.make(first);
    const looks = yield* Queue.unbounded<void>();
    let missNext = false;

    const settledWhen = <A>(
      timeoutSeconds: number,
      found: (each: Thread) => A | undefined,
    ): Effect.Effect<Option.Option<A>> =>
      SubscriptionRef.changes(thread).pipe(
        Stream.map(found),
        Stream.filter((each): each is A => each !== undefined),
        Stream.runHead,
        Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
        Effect.map(Option.flatten),
      );

    const wait = (input: typeof WaitInput.Type) =>
      input.runId === undefined
        ? settledWhen(input.timeoutSeconds, (each) =>
            each.sequence > (input.afterSequence ?? 0) &&
            (each.pendingRequestIds.length > 0 || !STILL_WORKING.has(each.status))
              ? answer(each, false)
              : undefined,
          ).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () => Effect.map(SubscriptionRef.get(thread), (each) => answer(each, true)),
              }),
            ),
          )
        : settledWhen(input.timeoutSeconds, (each) =>
            each.resultRun === undefined
              ? undefined
              : { ...answer(each, false), resultRun: each.resultRun },
          ).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () => Effect.map(SubscriptionRef.get(thread), (each) => answer(each, true)),
              }),
            ),
          );

    const unloaded = (id: string) =>
      SubscriptionRef.changes(listed).pipe(
        Stream.filter((now) => !now),
        Stream.runHead,
        Effect.andThen(
          Effect.fail(
            new Calls.CallFailed({ id, error: "CommandFailed", reason: `${id} stopped.` }),
          ),
        ),
      );

    const calls: Calls.Calls["Service"] = {
      run: (command, input) =>
        Effect.gen(function* () {
          if (!(yield* SubscriptionRef.get(listed)) || missNext) {
            missNext = false;
            return yield* notFound(command);
          }
          if (command === "threads.read") {
            const each = yield* SubscriptionRef.get(thread);
            return {
              recentRuns: Object.entries(each.runs).map(([runId, status]) => ({ runId, status })),
              items: each.items ?? [],
            };
          }
          if (command !== "threads.wait") return yield* notFound(command);
          const decoded = yield* Effect.orDie(Schema.decodeUnknownEffect(WaitInput)(input));
          return yield* Effect.raceFirst(wait(decoded), unloaded(command));
        }),
      watch: () => Stream.die("not used"),
    };

    let away = 0;
    return {
      threads: Threads.make(
        calls,
        {
          id: "machine:here",
          links: {
            list: Effect.succeed([]),
            call: (machine, { command, input }) =>
              Effect.suspend(() =>
                away-- > 0
                  ? Effect.fail(new CallNotSent({ machine, reason: "unreachable", detail: "" }))
                  : Effect.orDie(
                      calls.run(command, input, { who: "automation", level: "full-access" }),
                    ),
              ),
          },
        },
        Stream.unwrap(Effect.as(Queue.offer(looks, undefined), SubscriptionRef.changes(listed))),
      ),
      setListed: (now: boolean) => SubscriptionRef.set(listed, now),
      change: (next: Omit<Thread, "sequence">) =>
        SubscriptionRef.update(thread, (each) => ({ ...next, sequence: each.sequence + 1 })),
      waitingForThreads: Effect.asVoid(Queue.takeN(looks, 2)),
      isAwayFor: (times: number) =>
        Effect.sync(() => {
          away = times;
        }),
      missNextCall: Effect.sync(() => {
        missNext = true;
      }),
    };
  });

const automation = Schema.decodeUnknownSync(Automation)({
  id: "automation-nightly",
  name: "Nightly review",
  enabled: true,
  triggers: [{ id: "manual", kind: "manual" }],
  prompt: "Review what changed today.",
  projectId: "project-monodrive",
  machine: "machine:here",
  modelSelection: { instanceId: "scripted", model: "scripted-1" },
  accessMode: "auto-accept-edits",
  workspace: "worktree",
  threadMode: "new",
  threadId: "thread-1",
  missedGraceMinutes: 10,
  createdBy: { who: "person" },
  updatedBy: { who: "person" },
  createdAt: 0,
  updatedAt: 0,
  nextRuns: {},
  nextRunAt: null,
  lastRun: null,
});

const started = { threadId: "thread-1", runId: "run-1", sequence: 1 };

const running: Omit<Thread, "sequence"> = {
  status: "running",
  latestRunId: "run-1",
  runs: { "run-1": "running" },
  pendingRequestIds: [],
};

const continuedAndCompleted: Omit<Thread, "sequence"> = {
  status: "completed",
  latestRunId: "run-2",
  runs: { "run-1": "cancelled", "run-2": "completed" },
  pendingRequestIds: [],
  resultRun: { runId: "run-2", status: "completed" },
};

/** Moves the clock a second at a time, for at most two minutes, until `fiber` ends. */
const settle = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (let second = 0; second < 120 && fiber.pollUnsafe() === undefined; second++) {
      yield* TestClock.adjust("1 second");
    }
    return { exit: fiber.pollUnsafe(), at: yield* Clock.currentTimeMillis };
  });

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

describe("following an automation's thread", () => {
  it("makes a call again once threads.wait is listed again and ends with what it answers", async () => {
    const { exit } = await run(
      Effect.gen(function* () {
        const fake = yield* fakeThreads({ ...running, sequence: 1 });
        yield* fake.setListed(false);
        const fiber = yield* Effect.forkChild(fake.threads.finish(automation, started));
        yield* Effect.raceFirst(fake.waitingForThreads, Effect.asVoid(Fiber.await(fiber)));
        yield* fake.change(continuedAndCompleted);
        yield* fake.setListed(true);
        return yield* settle(fiber);
      }),
    );
    expect(exit).toEqual(Exit.succeed("succeeded"));
  });

  it("fails the run with the call's own error once threads has been gone a minute", async () => {
    const { exit, at } = await run(
      Effect.gen(function* () {
        const fake = yield* fakeThreads({ ...running, sequence: 1 });
        yield* fake.setListed(false);
        const fiber = yield* Effect.forkChild(fake.threads.finish(automation, started));
        return yield* settle(fiber);
      }),
    );
    expect(
      exit !== undefined && Exit.isFailure(exit) ? String(exit.cause) : String(exit),
    ).toContain("threads.wait: No command named threads.wait.");
    expect(at).toBeGreaterThanOrEqual(60_000);
  });

  it("makes a call again when it found no command though threads.wait is listed", async () => {
    const { exit } = await run(
      Effect.gen(function* () {
        const fake = yield* fakeThreads({ ...continuedAndCompleted, sequence: 2 });
        yield* fake.missNextCall;
        const fiber = yield* Effect.forkChild(fake.threads.finish(automation, started));
        return yield* settle(fiber);
      }),
    );
    expect(exit).toEqual(Exit.succeed("succeeded"));
  });

  it("keeps following a thread on a linked machine that is away for a while", async () => {
    const { exit } = await run(
      Effect.gen(function* () {
        const fake = yield* fakeThreads({ ...continuedAndCompleted, sequence: 2 });
        yield* fake.isAwayFor(4);
        const fiber = yield* Effect.forkChild(
          fake.threads.finish(automation, { ...started, machine: "machine:mac" }),
        );
        return yield* settle(fiber);
      }),
    );
    expect(exit).toEqual(Exit.succeed("succeeded"));
  });

  it("ends waiting when the run a restart continued asks a person", async () => {
    const { exit } = await run(
      Effect.gen(function* () {
        const fake = yield* fakeThreads({ ...running, sequence: 1 });
        const fiber = yield* Effect.forkChild(fake.threads.finish(automation, started));
        yield* fake.change({
          status: "running",
          latestRunId: "run-2",
          runs: { "run-1": "cancelled", "run-2": "running" },
          pendingRequestIds: ["request-1"],
        });
        return yield* settle(fiber);
      }),
    );
    expect(exit).toEqual(Exit.succeed("waiting"));
  });

  it("fails with what the agent's own run failed with, not an earlier run's error", async () => {
    const { exit } = await run(
      Effect.gen(function* () {
        const fake = yield* fakeThreads({ ...running, sequence: 1 });
        const fiber = yield* Effect.forkChild(fake.threads.finish(automation, started));
        yield* fake.change({
          status: "failed",
          latestRunId: "run-1",
          runs: { "run-1": "failed" },
          pendingRequestIds: [],
          resultRun: { runId: "run-1", status: "failed" },
          items: [
            { type: "error", runId: "run-0", text: "The API is overloaded." },
            { type: "error", runId: "run-1", text: "Usage limit reached until 18:00." },
            { type: "assistant_message", runId: "run-1", text: "I will stop here." },
          ],
        });
        return yield* settle(fiber);
      }),
    );
    expect(exit).toEqual(Exit.fail(new RunFailed({ message: "Usage limit reached until 18:00." })));
  });
});
