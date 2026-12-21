import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Follower from "../src/follower.ts";

interface Read {
  readonly state: "open";
  readonly updatedAt: string;
  readonly closedAt: null;
  readonly read: number;
}

/** A follower over a pull request whose reads `script` answers in turn, the last one ever after. */
const following = (script: ReadonlyArray<"ok" | "fails" | "dies">) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const follower = Follower.make<Read, string>(scope);
    let reads = 0;
    const read = Effect.suspend(() => {
      const outcome = script[Math.min(reads, script.length - 1)];
      reads++;
      if (outcome === "dies") return Effect.die(new Error("the provider threw"));
      if (outcome === "fails") return Effect.fail({ reason: "GitHub said no." });
      return Effect.succeed<Read>({
        state: "open",
        updatedAt: new Date(0).toISOString(),
        closedAt: null,
        read: reads,
      });
    });
    const subscribe = Effect.gen(function* () {
      const items = yield* Queue.unbounded<Follower.Item<Read>>();
      yield* follower
        .follow("github.com/donnes/monodrive#7", {
          owner: "github",
          stopped: "github is off.",
          read,
        })
        .pipe(
          Stream.runForEach((item) => Queue.offer(items, item)),
          Effect.forkScoped,
        );
      return items;
    });
    const settle = TestClock.adjust("1 millis");
    return { follower, subscribe, settle, reads: () => reads };
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

describe("following a pull request", () => {
  it("says a read that dies is unavailable, backs off and keeps reading", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { subscribe } = yield* following(["dies", "ok"]);
        const items = yield* subscribe;
        const first = yield* Queue.take(items);
        yield* TestClock.adjust("1 minute");
        const second = yield* Queue.take(items);
        return [first._tag, second._tag];
      }),
    );
    expect(result).toEqual(["unavailable", "pullRequest"]);
  });

  it("answers a refresh from a read less than ten seconds old", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { follower, subscribe, settle, reads } = yield* following(["ok"]);
        const items = yield* subscribe;
        yield* Queue.take(items);
        yield* follower.refresh("github.com/donnes/monodrive#7");
        yield* settle;
        const soon = reads();
        yield* TestClock.adjust("10 seconds");
        yield* follower.refresh("github.com/donnes/monodrive#7");
        yield* Queue.take(items);
        return { soon, later: reads() };
      }),
    );
    expect(result).toEqual({ soon: 1, later: 2 });
  });

  it("wakes an active follower immediately when forced within ten seconds", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { follower, subscribe, reads } = yield* following(["ok"]);
        const items = yield* subscribe;
        const first = yield* Queue.take(items);
        yield* follower.refresh("github.com/donnes/monodrive#7", { force: true });
        const second = yield* Queue.take(items);
        return {
          first: first._tag === "pullRequest" ? first.pullRequest.read : null,
          second: second._tag === "pullRequest" ? second.pullRequest.read : null,
          reads: reads(),
        };
      }),
    );
    expect(result).toEqual({ first: 1, second: 2, reads: 2 });
  });

  it("starts one poller for subscribers that arrive together", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { subscribe, settle, reads } = yield* following(["ok"]);
        const [a, b] = yield* Effect.all([subscribe, subscribe], { concurrency: "unbounded" });
        yield* Queue.take(a);
        yield* Queue.take(b);
        yield* settle;
        return reads();
      }),
    );
    expect(result).toBe(1);
  });

  it("emits the recent snapshot immediately on resubscribe within ten seconds", async () => {
    const result = await run(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const follower = Follower.make<Read, string>(scope);
        let reads = 0;
        const read = Effect.suspend(() => {
          reads++;
          return Effect.succeed<Read>({
            state: "open",
            updatedAt: new Date(0).toISOString(),
            closedAt: null,
            read: reads,
          });
        });
        const target = { owner: "github", stopped: "github is off.", read };
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const q = yield* Queue.unbounded<Follower.Item<Read>>();
            yield* follower.follow("github.com/donnes/monodrive#7", target).pipe(
              Stream.runForEach((item) => Queue.offer(q, item)),
              Effect.forkScoped,
            );
            return yield* Queue.take(q);
          }),
        );
        const second = yield* Effect.scoped(
          Effect.gen(function* () {
            const q = yield* Queue.unbounded<Follower.Item<Read>>();
            yield* follower.follow("github.com/donnes/monodrive#7", target).pipe(
              Stream.runForEach((item) => Queue.offer(q, item)),
              Effect.forkScoped,
            );
            return yield* Queue.take(q);
          }),
        );
        return {
          first: first._tag === "pullRequest" ? first.pullRequest.read : null,
          second: second._tag === "pullRequest" ? second.pullRequest.read : null,
          reads,
        };
      }),
    );
    expect(result).toEqual({ first: 1, second: 1, reads: 1 });
  });
});
