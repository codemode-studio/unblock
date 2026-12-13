import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "vite-plus/test";

import * as AgentDeadline from "../src/agent-deadline.ts";

const signedOut = { GH_TOKEN: "", GH_CONFIG_DIR: "/signed-out" };

it("starts a thread's agent signed out once choosing its account takes three seconds", async () => {
  const started = await Effect.runPromise(
    Effect.gen(function* () {
      const starting = yield* Effect.forkChild(
        AgentDeadline.withinDeadline("/work/vorea", Effect.never, signedOut),
      );
      yield* TestClock.adjust("2999 millis");
      const before = starting.pollUnsafe();
      yield* TestClock.adjust("1 millis");
      return { before, after: starting.pollUnsafe() };
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(started).toEqual({ before: undefined, after: Exit.succeed(signedOut) });
});
