import type { StreamItem } from "@unblock/contracts/stream";
import { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as ThreadFinished from "../src/threadFinished.ts";
import type * as Trigger from "../src/Trigger.ts";

const HOUR = 3_600_000;

const settle = Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, {
  discard: true,
});

const shell = (id: string, status: string, latestRunId: string | null) => ({
  id,
  projectId: "project-monodrive",
  status,
  latestRunId,
});

const snapshot = (...threads: ReadonlyArray<ReturnType<typeof shell>>) => ({
  sequence: 1,
  item: { kind: "snapshot", snapshot: { threads } },
});

/** `threads.shell` as a test drives it: each subscription reads the next queue. */
const fakeShells = Effect.gen(function* () {
  const subscriptions: Array<Queue.Queue<StreamItem, Calls.CallFailed>> = [];
  const calls: Calls.Calls["Service"] = {
    run: () => Effect.die("not used"),
    watch: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<StreamItem, Calls.CallFailed>();
          subscriptions.push(queue);
          return Stream.fromQueue(queue);
        }),
      ),
  };
  return { calls, subscriptions };
});

describe("the thread-finished trigger", () => {
  it("fires for a thread that ended while its stream reconnected, and waits for threads to come back instead of retrying", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { calls, subscriptions } = yield* fakeShells;
        const listed = yield* SubscriptionRef.make(true);
        const kind = ThreadFinished.make(calls, SubscriptionRef.changes(listed));
        const armed = yield* SubscriptionRef.make<ReadonlyArray<Trigger.Armed>>([
          {
            automationId: "automation-review",
            projectId: "project-monodrive",
            trigger: { id: "t1", kind: "thread-finished", projectId: "project-monodrive" },
          },
        ]);
        const fired: Array<string | undefined> = [];
        yield* kind.implementation.follow!(SubscriptionRef.changes(armed), (firing) =>
          Effect.sync(() => void fired.push(firing.eventKey)),
        );
        yield* settle;
        yield* Queue.offer(subscriptions[0]!, snapshot(shell("thread-1", "running", "run-1")));
        yield* settle;
        yield* SubscriptionRef.set(listed, false);
        yield* Queue.fail(
          subscriptions[0]!,
          new Calls.CallFailed({ id: "threads.shell", error: "StreamNotFound", reason: "gone" }),
        );
        yield* settle;
        yield* TestClock.adjust(HOUR);
        yield* settle;
        const whileGone = subscriptions.length;
        yield* SubscriptionRef.set(listed, true);
        yield* settle;
        yield* Queue.offer(
          subscriptions[1]!,
          snapshot(shell("thread-1", "completed", "run-1"), shell("thread-2", "running", "run-2")),
        );
        yield* settle;
        yield* Queue.fail(
          subscriptions[1]!,
          new Calls.CallFailed({ id: "threads.shell", error: "Lost", reason: "lost" }),
        );
        yield* settle;
        const beforeBackoff = subscriptions.length;
        yield* TestClock.adjust(1_000);
        yield* settle;
        return { fired, whileGone, beforeBackoff, afterBackoff: subscriptions.length };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      fired: ["thread-1:run-1"],
      whileGone: 1,
      beforeBackoff: 2,
      afterBackoff: 3,
    });
  });
});
