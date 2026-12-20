import { withGitCheckoutLease } from "@unblock/orchestration/workspace/workspaceLease";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Access from "../src/access.ts";
import type * as Folders from "../src/folders.ts";

const AGENT = { who: "agent", level: "auto", thread: "thread-1" } as const;

describe("a branch switch", () => {
  it("sees a thread that started running while it waited for the checkout", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const root = "/scratch/fsearch";
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* withGitCheckoutLease(
          root,
          Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(holding);

        let running: ReadonlyArray<Folders.Work> = [];
        let switched = false;
        const switching = yield* Access.exclusive({
          root,
          caller: AGENT,
          action: "switching branches",
          running: () => Effect.sync(() => running),
          effect: Effect.sync(() => {
            switched = true;
          }),
        }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        const waited = switching.pollUnsafe() === undefined;

        running = [{ thread: "thread-2", title: "Index the home folder" }];
        yield* Deferred.succeed(release, undefined);
        const refusal = yield* Fiber.join(switching);
        return { reason: refusal.reason, switched, waited };
      }),
    );

    expect(result.waited).toBe(true);

    expect(result.reason).toContain(
      `Thread "Index the home folder" is running in /scratch/fsearch`,
    );
    expect(result.switched).toBe(false);
  });
});

describe("a push, pull or fetch", () => {
  it("is stopped at its deadline, its cleanup run, with a reason naming the remote", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        let stopped = false;
        const pushing = yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              stopped = true;
            }),
          ),
          Access.withDeadline("Pushing to", "origin/main"),
          Effect.flip,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Access.REMOTE_DEADLINE);
        const failure = yield* Fiber.join(pushing);
        return { reason: failure.reason, stopped };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result.reason).toContain(
      "Pushing to origin/main did not finish in 15 minutes, so Unblock stopped it. Check that its server answers",
    );
    expect(result.stopped).toBe(true);
  });
});
