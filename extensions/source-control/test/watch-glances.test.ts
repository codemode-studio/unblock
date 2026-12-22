import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "vite-plus/test";

import * as WatchGlances from "../src/watch-glances.ts";

it("reads a watched pull request in full when its fingerprint moves, while checks run, when asked fresh and every half hour, and otherwise only glances at it", async () => {
  const host = { status: "OPEN SUCCESS:3", remarks: "0", running: false, says: true };
  const asked = { full: 0, glances: 0 };
  const full = Effect.sync(() => {
    asked.full += 1;
    return { open: true, running: host.running, status: host.status };
  });
  const fingerprint = Effect.sync(() => {
    asked.glances += 1;
    return host.says ? { status: host.status, remarks: host.remarks } : null;
  });
  const steps = await Effect.runPromise(
    Effect.gen(function* () {
      const glances = WatchGlances.make<Effect.Success<typeof full>>();
      const fullReads = (fresh = false) =>
        Effect.gen(function* () {
          const before = { ...asked };
          const { read } = yield* glances.read({ key: "unblock#1", fresh, fingerprint, full });
          expect(read.status).toBe(host.status);
          yield* TestClock.adjust("1 minute");
          expect(asked.glances - before.glances).toBe(1);
          return asked.full - before.full;
        });
      const first = yield* fullReads();
      const quiet = [yield* fullReads(), yield* fullReads()];
      host.status = "OPEN FAILURE:1,SUCCESS:2";
      const failed = [yield* fullReads(), yield* fullReads()];
      host.remarks = "1";
      const commented = yield* fullReads();
      const fresh = yield* fullReads(true);
      host.running = true;
      host.status = "OPEN IN_PROGRESS:1";
      const running = [yield* fullReads(), yield* fullReads()];
      host.running = false;
      host.status = "OPEN SUCCESS:3";
      const settled = [yield* fullReads(), yield* fullReads()];
      yield* TestClock.adjust("30 minutes");
      const due = [yield* fullReads(), yield* fullReads()];
      host.says = false;
      const unsure = [yield* fullReads(), yield* fullReads()];
      return { first, quiet, failed, commented, fresh, running, settled, due, unsure };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(steps).toEqual({
    first: 1,
    quiet: [0, 0],
    failed: [1, 0],
    commented: 1,
    fresh: 1,
    running: [1, 1],
    settled: [1, 0],
    due: [1, 0],
    unsure: [1, 1],
  });
});
