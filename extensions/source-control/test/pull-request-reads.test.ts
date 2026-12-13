import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as PullRequestReads from "../src/pull-request-reads.ts";

interface Pull {
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

const REPOSITORY = "github.com/donnes/monodrive";

/** A host whose answers `answer` decides per pull request, counting each read it is asked for. */
const host = (answer: (number: number) => Effect.Effect<Pull, PullRequestReads.Failed>) =>
  Effect.gen(function* () {
    const reads = yield* PullRequestReads.make<Pull>();
    const asked: Array<number> = [];
    const read = (number: number, options: { account?: string; fresh?: boolean } = {}) =>
      reads
        .read({
          repository: REPOSITORY,
          number,
          account: options.account ?? "github.com/donnes",
          fresh: options.fresh ?? false,
          read: Effect.suspend(() => {
            asked.push(number);
            return answer(number);
          }),
        })
        .pipe(Effect.result);
    return { read, asked };
  });

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

describe("reading threads' pull requests", () => {
  it("reads a pull request once however many ask, and again on its cadence", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host((number) =>
          Effect.as(TestClock.adjust("1 second"), {
            number,
            state: "open" as const,
            updatedAt: new Date(0).toISOString(),
            closedAt: null,
          }),
        );
        const together = yield* Effect.all([pulls.read(7), pulls.read(7), pulls.read(7)], {
          concurrency: "unbounded",
        });
        yield* pulls.read(7);
        const first = pulls.asked.length;
        yield* TestClock.adjust("5 minutes");
        yield* pulls.read(7);
        yield* pulls.read(7, { fresh: true });
        return { together: together.map((each) => each._tag), first, all: pulls.asked.length };
      }),
    );

    expect(asked).toEqual({ together: ["Success", "Success", "Success"], first: 1, all: 3 });
  });

  it("backs off after a failed read, and waits fifteen minutes for one that no longer exists", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host((number) =>
          Effect.fail({
            reason: number === 404 ? "not-found" : "failed",
            message: "GitHub said no.",
          }),
        );
        const counts: Array<number> = [];
        const at = (minutes: number) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(minutes * 60_000);
            yield* pulls.read(7, { fresh: true });
            yield* pulls.read(404, { fresh: true });
            counts.push(pulls.asked.length);
          });
        for (const minute of [0, 0.5, 1, 2, 3, 14, 15]) yield* at(minute);
        return { counts, asked: pulls.asked };
      }),
    );

    expect(asked.counts).toEqual([2, 2, 3, 3, 4, 5, 6]);
  });

  it("pauses an account the host rate-limits, and no other", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host((number) =>
          number === 1
            ? Effect.fail({ reason: "rate-limited", message: "Slow down.", retryAt: 10 * 60_000 })
            : Effect.succeed({
                number,
                state: "open" as const,
                updatedAt: new Date(0).toISOString(),
                closedAt: null,
              }),
        );
        yield* pulls.read(1);
        const paused = yield* pulls.read(2);
        const other = yield* pulls.read(3, { account: "github.com/donnes-work" });
        yield* TestClock.setTime(10 * 60_000);
        yield* pulls.read(2);
        return { paused: paused._tag, other: other._tag, asked: pulls.asked };
      }),
    );

    expect(asked).toEqual({ paused: "Failure", other: "Success", asked: [1, 3, 2] });
  });

  it("never reads a merged pull request again, nor one closed a day ago", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host((number) =>
          Effect.succeed({
            number,
            state: number === 1 ? ("merged" as const) : ("closed" as const),
            updatedAt: new Date(0).toISOString(),
            closedAt: new Date(0).toISOString(),
          }),
        );
        yield* TestClock.setTime(2 * 24 * 60 * 60_000);
        yield* pulls.read(1);
        yield* pulls.read(2);
        yield* TestClock.adjust("1 day");
        yield* pulls.read(1);
        yield* pulls.read(2);
        return pulls.asked;
      }),
    );

    expect(asked).toEqual([1, 2]);
  });

  it("keeps an account under its reads a minute, and spreads its pull requests out", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host((number) =>
          Effect.succeed({
            number,
            state: "open" as const,
            updatedAt: new Date(0).toISOString(),
            closedAt: null,
          }),
        );
        const numbers = Array.from({ length: 100 }, (_, index) => index + 1);
        const perMinute: Array<number> = [];
        for (let minute = 0; minute < 10; minute++) {
          const before = pulls.asked.length;
          yield* Effect.forEach(numbers, (number) => pulls.read(number));
          perMinute.push(pulls.asked.length - before);
          yield* TestClock.adjust("1 minute");
        }
        return { perMinute, distinct: new Set(pulls.asked).size };
      }),
    );

    expect(Math.max(...asked.perMinute)).toBeLessThanOrEqual(PullRequestReads.READS_PER_MINUTE);
    expect(asked.distinct).toBe(100);
  });
});
