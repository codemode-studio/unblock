import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { FIRST_PASS_AFTER, PASS_EVERY, schedule } from "../src/storage.ts";

it.effect(
  "no pass runs until the kernel has started and the first wait is over, then one an hour",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const passes = yield* Ref.make(0);
      yield* schedule({
        started: Deferred.await(started),
        first: FIRST_PASS_AFTER,
        every: PASS_EVERY,
        pass: Ref.update(passes, (count) => count + 1),
      }).pipe(Effect.forkScoped);

      yield* TestClock.adjust("1 day");
      assert.equal(yield* Ref.get(passes), 0);

      yield* Deferred.succeed(started, undefined);
      yield* TestClock.adjust("9 minutes");
      assert.equal(yield* Ref.get(passes), 0);
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* Ref.get(passes), 1);
      yield* TestClock.adjust("59 minutes");
      assert.equal(yield* Ref.get(passes), 1);
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* Ref.get(passes), 2);
    }),
);

it.effect("a pass that fails leaves the next one on its time", () =>
  Effect.gen(function* () {
    const passes = yield* Ref.make(0);
    yield* schedule({
      started: Effect.void,
      first: FIRST_PASS_AFTER,
      every: PASS_EVERY,
      pass: Ref.updateAndGet(passes, (count) => count + 1).pipe(
        Effect.flatMap((count) => (count === 1 ? Effect.fail("disk full") : Effect.void)),
      ),
    }).pipe(Effect.forkScoped);

    yield* TestClock.adjust(FIRST_PASS_AFTER);
    assert.equal(yield* Ref.get(passes), 1);
    yield* TestClock.adjust(PASS_EVERY);
    assert.equal(yield* Ref.get(passes), 2);
  }),
);
