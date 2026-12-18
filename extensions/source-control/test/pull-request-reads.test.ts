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

const open = (number: number) =>
  Effect.succeed({
    number,
    state: "open" as const,
    updatedAt: new Date(0).toISOString(),
    closedAt: null,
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

  it("keeps what one account read from another, when both ask at once and once it is read", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const reads = yield* PullRequestReads.make<Pull & { readonly by: string }>();
        const asked: Array<string> = [];
        const as = (account: string, number: number) =>
          reads
            .read({
              repository: REPOSITORY,
              number,
              account,
              fresh: false,
              read: Effect.suspend(() => {
                asked.push(`${account} ${number}`);
                return Effect.as(TestClock.adjust("1 second"), {
                  number,
                  state: "merged" as const,
                  updatedAt: new Date(0).toISOString(),
                  closedAt: new Date(0).toISOString(),
                  by: account,
                });
              }),
            })
            .pipe(Effect.map((read) => read.by));
        const one = yield* as("github.com/donnes-personal", 7);
        const other = yield* as("github.com/donnes-work", 7);
        const together = yield* Effect.all(
          [as("github.com/donnes-personal", 8), as("github.com/donnes-work", 8)],
          { concurrency: "unbounded" },
        );
        const again = yield* as("github.com/donnes-work", 7);
        return { one, other, together, again, asked };
      }),
    );

    expect(outcome).toEqual({
      one: "github.com/donnes-personal",
      other: "github.com/donnes-work",
      together: ["github.com/donnes-personal", "github.com/donnes-work"],
      again: "github.com/donnes-work",
      asked: [
        "github.com/donnes-personal 7",
        "github.com/donnes-work 7",
        "github.com/donnes-personal 8",
        "github.com/donnes-work 8",
      ],
    });
  });

  it("forgets the oldest merged pull request past the most it keeps, and reads it once more when asked", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host((number) =>
          Effect.succeed({
            number,
            state: "merged" as const,
            updatedAt: new Date(0).toISOString(),
            closedAt: new Date(0).toISOString(),
          }),
        );
        for (let number = 1; number <= PullRequestReads.SETTLED_MOST + 1; number++) {
          yield* pulls.read(number, { fresh: true });
        }
        yield* TestClock.adjust("1 minute");
        const before = pulls.asked.length;
        yield* pulls.read(PullRequestReads.SETTLED_MOST + 1);
        const kept = pulls.asked.length - before;
        yield* pulls.read(1);
        return { kept, forgotten: pulls.asked.length - before };
      }),
    );

    expect(asked).toEqual({ kept: 0, forgotten: 1 });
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

  it("counts reads asked for fresh in the account's budget, so reads on the cadence wait once they spent it", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const pulls = yield* host(open);
        for (let read = 0; read < PullRequestReads.READS_PER_MINUTE; read++) {
          yield* pulls.read(read + 1, { fresh: true });
        }
        const spent = pulls.asked.length;
        const onCadence = yield* pulls.read(100);
        const afterCadence = pulls.asked.length;
        yield* pulls.read(101, { fresh: true });
        const afterFresh = pulls.asked.length;
        yield* TestClock.adjust("1 minute");
        yield* pulls.read(100);
        return {
          spent,
          onCadence: onCadence._tag,
          afterCadence,
          afterFresh,
          nextMinute: pulls.asked.length,
        };
      }),
    );

    expect(asked).toEqual({
      spent: PullRequestReads.READS_PER_MINUTE,
      onCadence: "Failure",
      afterCadence: PullRequestReads.READS_PER_MINUTE,
      afterFresh: PullRequestReads.READS_PER_MINUTE + 1,
      nextMinute: PullRequestReads.READS_PER_MINUTE + 2,
    });
  });

  it("gives a watch's reads and a thread's one budget and one pause per account", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const accounts = PullRequestReads.makeAccounts();
        const links = yield* PullRequestReads.make<Pull>(accounts);
        const watches = yield* PullRequestReads.make<Pull>(accounts);
        const counted: Array<string> = [];
        const read =
          (reads: typeof links, kind: string, account = "github.com/donnes") =>
          (number: number, answer: Effect.Effect<Pull, PullRequestReads.Failed>) =>
            reads
              .read({
                repository: REPOSITORY,
                number,
                account,
                fresh: false,
                read: Effect.suspend(() => {
                  counted.push(kind);
                  return answer;
                }),
              })
              .pipe(Effect.result);
        for (let number = 1; number <= PullRequestReads.READS_PER_MINUTE; number++) {
          yield* read(number % 2 === 0 ? links : watches, "spent")(number, open(number));
        }
        yield* read(watches, "over budget")(100, open(100));
        yield* read(links, "over budget")(101, open(101));
        yield* TestClock.adjust("1 minute");
        yield* read(links, "rate-limited")(
          102,
          Effect.fail({ reason: "rate-limited", message: "Slow down.", retryAt: 5 * 60_000 }),
        );
        yield* read(watches, "paused")(103, open(103));
        yield* read(watches, "other account", "github.com/donnes-work")(104, open(104));
        return counted;
      }),
    );

    expect(asked).toEqual([
      ...Array.from({ length: PullRequestReads.READS_PER_MINUTE }, () => "spent"),
      "rate-limited",
      "other account",
    ]);
  });

  it("counts a person's inbox read past the budget, so threads' reads on the cadence wait for the next minute", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accounts = PullRequestReads.makeAccounts();
        const links = yield* PullRequestReads.make<Pull>(accounts);
        const account = "github.com/donnes";
        const freshPastBudget = yield* PullRequestReads.take(
          accounts,
          account,
          PullRequestReads.READS_PER_MINUTE + 5,
          true,
        );
        const asked: Array<number> = [];
        const thread = links
          .read({
            repository: REPOSITORY,
            number: 1,
            account,
            fresh: false,
            read: Effect.suspend(() => {
              asked.push(1);
              return open(1);
            }),
          })
          .pipe(Effect.result);
        yield* thread;
        const sameMinute = asked.length;
        yield* TestClock.adjust("1 minute");
        yield* thread;
        return { freshPastBudget, sameMinute, nextMinute: asked.length };
      }),
    );

    expect(outcome).toEqual({ freshPastBudget: undefined, sameMinute: 0, nextMinute: 1 });
  });

  it("counts the inbox's reads in the budget threads' reads spend, and refuses them past it or while paused", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accounts = PullRequestReads.makeAccounts();
        const links = yield* PullRequestReads.make<Pull>(accounts);
        const account = "github.com/donnes";
        const take = (count: number, fresh = false) =>
          PullRequestReads.take(accounts, account, count, fresh);
        const inboxFirst = yield* take(5);
        const asked: Array<number> = [];
        for (let number = 1; number <= PullRequestReads.READS_PER_MINUTE; number++) {
          yield* links
            .read({
              repository: REPOSITORY,
              number,
              account,
              fresh: false,
              read: Effect.suspend(() => {
                asked.push(number);
                return open(number);
              }),
            })
            .pipe(Effect.result);
        }
        const threadReads = asked.length;
        const inboxOver = yield* take(5);
        const inboxFresh = yield* take(5, true);
        yield* TestClock.adjust("1 minute");
        const nextMinute = yield* take(5);
        yield* PullRequestReads.pause(accounts, account, 2 * 60_000 + 30_000);
        const paused = yield* take(1, true);
        const otherAccount = yield* PullRequestReads.take(
          accounts,
          "github.com/donnes-work",
          1,
          false,
        );
        return { inboxFirst, threadReads, inboxOver, inboxFresh, nextMinute, paused, otherAccount };
      }),
    );

    expect(outcome).toMatchObject({
      inboxFirst: undefined,
      threadReads: PullRequestReads.READS_PER_MINUTE - 5,
      inboxFresh: undefined,
      nextMinute: undefined,
      otherAccount: undefined,
    });
    expect(outcome.inboxOver).toContain("has read its share");
    expect(outcome.paused).toContain("rate limited until");
  });
});
