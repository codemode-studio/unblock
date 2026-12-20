import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import * as Feeds from "../src/feeds.ts";

it("replaces stale events on overflow and preserves changes during recovery for each subscriber", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const feed = Feeds.make<number>();
        let state = 0;
        const subscribe = (snapshot: Effect.Effect<number>) =>
          Stream.toPull(
            feed.subscribe({
              snapshot,
              first: (n) => [`first:${n}`],
              again: (n) => [`again:${n}`],
              each: (n) => [`event:${n}`],
            }),
          );
        const fast = yield* subscribe(Effect.sync(() => state));
        const slow = yield* subscribe(
          Effect.gen(function* () {
            const captured = state;
            if (captured > 0) yield* feed.publish(++state);
            return captured;
          }),
        );
        expect(yield* slow).toEqual(["first:0"]);
        expect(yield* fast).toEqual(["first:0"]);
        for (let n = 1; n <= 2 * Feeds.BUFFER + 3; n++) {
          if (n === Feeds.BUFFER + 1) expect(yield* slow).toEqual(["event:1"]);
          yield* feed.publish(++state);
          expect(yield* fast).toEqual([`event:${n}`]);
        }
        const captured = state;
        expect(yield* slow).toEqual([`again:${captured}`]);
        expect(yield* slow).toEqual([`event:${state}`]);
        expect(yield* fast).toEqual([`event:${state}`]);
      }),
    ),
  );
});
