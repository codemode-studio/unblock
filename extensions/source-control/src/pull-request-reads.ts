import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Schedule from "./schedule.ts";

/** Reads one account may make in a minute on its own cadence, so 1,200 an hour at most. */
export const READS_PER_MINUTE = 20;
const MINUTE_MS = 60 * 1_000;
const RATE_LIMIT_PAUSE_MS = 60 * 1_000;
const MISSING_RETRY_MS = 15 * 60 * 1_000;

/** Pull requests kept that are never read again; past it the oldest is forgotten, and read once more if asked for. */
export const SETTLED_MOST = 500;

const keyOf = (account: string, repository: string, number: number) =>
  `${account}\u0000${repository}#${number}`;

export interface Pulled extends Schedule.Read {
  readonly number: number;
}

/** Why a read failed, as the provider says: rate-limited and not-found change what happens next. */
export interface Failed {
  readonly reason: string;
  readonly message: string;
  readonly retryAt?: number | undefined;
}

export class Unread extends Schema.TaggedError<Unread>()("PullRequestUnread", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

interface Entry<P> {
  readonly account: string;
  readonly pullRequest: P | undefined;
  readonly nextAt: number;
  readonly failure: { readonly reason: string; readonly backoffMs: number } | undefined;
}

/** What every kind of read shares per account: a rate limit's pause and the budget of reads. */
export const makeAccounts = () => ({
  pausedUntil: new Map<string, number>(),
  spent: new Map<string, Array<number>>(),
});
export type Accounts = ReturnType<typeof makeAccounts>;

const pauseOf = (accounts: Accounts, account: string, retryAt: number | undefined, now: number) => {
  const until = Math.max(retryAt ?? now + RATE_LIMIT_PAUSE_MS, now);
  accounts.pausedUntil.set(account, Math.max(until, accounts.pausedUntil.get(account) ?? 0));
};

/** Pauses every read `account` makes until a rate limit's reset, or a minute when the host names none. */
export const pause = (accounts: Accounts, account: string, retryAt: number | undefined) =>
  Effect.map(Clock.currentTimeMillis, (now) => pauseOf(accounts, account, retryAt, now));

/**
 * Counts `count` reads `account` is about to make together, from the same
 * budget as every other read: refused while a rate limit pauses the account,
 * and, unless `fresh`, when they do not all fit in its reads for this minute.
 * Why it is refused, or undefined when the reads may go ahead.
 */
export const take = (accounts: Accounts, account: string, count: number, fresh: boolean) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const paused = accounts.pausedUntil.get(account) ?? 0;
    if (paused > now) {
      return `${account} is rate limited until ${new Date(paused).toISOString()}.`;
    }
    const recent = (accounts.spent.get(account) ?? []).filter((at) => now - at < MINUTE_MS);
    const fits = recent.length + count <= READS_PER_MINUTE;
    accounts.spent.set(
      account,
      fits || fresh ? [...recent, ...Array.from({ length: count }, () => now)] : recent,
    );
    return fits || fresh
      ? undefined
      : `${account} has read its share of the code host for now; the inbox is read again later.`;
  });

/**
 * What threads' pull requests read, kept per pull request and the account
 * that read it, so one account is never shown what another read: each is read at
 * most once however many threads link to it, again only when its cadence
 * says (`schedule.ts`) or a caller has reason to think it changed, and never
 * while a failed read backs off or its account is paused by a rate limit.
 * Every read counts against the account's `READS_PER_MINUTE`; once those are
 * spent, reads on the cadence stop while those a caller asks for fresh are
 * still made, and an account's pull requests are spread out so they all fit
 * in that budget.
 */
export const make = <P extends Pulled>(accounts: Accounts = makeAccounts()) =>
  Effect.sync(() => {
    const entries = new Map<string, Entry<P>>();
    const reading = new Map<string, Deferred.Deferred<P, Unread>>();
    const { pausedUntil, spent } = accounts;

    const spacing = (account: string) => {
      let followed = 0;
      for (const entry of entries.values()) {
        if (entry.account === account && Number.isFinite(entry.nextAt)) followed++;
      }
      return (followed * MINUTE_MS) / READS_PER_MINUTE;
    };

    const settled = (entry: Entry<P>) => !Number.isFinite(entry.nextAt);

    const forgetOldestSettled = () => {
      const kept = [...entries].filter(([, entry]) => settled(entry));
      const oldest = kept[0];
      if (kept.length > SETTLED_MOST && oldest !== undefined) entries.delete(oldest[0]);
    };

    const spend = (account: string, now: number) => {
      const recent = (spent.get(account) ?? []).filter((at) => now - at < MINUTE_MS);
      if (recent.length >= READS_PER_MINUTE) {
        spent.set(account, recent);
        return false;
      }
      spent.set(account, [...recent, now]);
      return true;
    };

    /** What `account` knows of pull request `number` of `repository` without a read, while that is good enough. */
    const known = (repository: string, number: number, account: string, fresh: boolean) =>
      Effect.map(Clock.currentTimeMillis, (now): P | Unread | undefined => {
        const entry = entries.get(keyOf(account, repository, number));
        if (entry === undefined || now >= entry.nextAt) return undefined;
        if (entry.failure !== undefined)
          return entry.pullRequest ?? new Unread({ reason: entry.failure.reason });
        return fresh ? undefined : entry.pullRequest;
      });

    /** Keeps what a read returned, whoever made it. */
    const remember = (repository: string, account: string, pullRequest: P) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const wait = Schedule.nextRead(pullRequest, now);
        const key = keyOf(account, repository, pullRequest.number);
        entries.delete(key);
        entries.set(key, {
          account,
          pullRequest,
          nextAt: wait === null ? Infinity : now + Math.max(wait, spacing(account)),
          failure: undefined,
        });
        if (wait === null) forgetOldestSettled();
        return pullRequest;
      });

    const failed = (repository: string, number: number, account: string, error: Failed) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const key = keyOf(account, repository, number);
        const entry = entries.get(key);
        if (error.reason === "rate-limited") {
          pauseOf(accounts, account, error.retryAt, now);
          return new Unread({ reason: error.message });
        }
        const backoffMs =
          error.reason === "not-found"
            ? MISSING_RETRY_MS
            : Schedule.backoff(entry?.failure?.backoffMs);
        entries.set(key, {
          account,
          pullRequest: entry?.pullRequest,
          nextAt: now + backoffMs,
          failure: {
            reason:
              error.reason === "not-found"
                ? `Pull request ${number} of ${repository} no longer exists, or ${account} cannot see it.`
                : error.message,
            backoffMs,
          },
        });
        return new Unread({ reason: error.message });
      });

    /**
     * Pull request `number` of `repository` as `account` reads it with
     * `read`, or what is known of it when a read now would be one too many.
     */
    const read = <R>(input: {
      readonly repository: string;
      readonly number: number;
      readonly account: string;
      readonly fresh: boolean;
      readonly read: Effect.Effect<P, Failed, R>;
    }): Effect.Effect<P, Unread, R> =>
      Effect.gen(function* () {
        const { repository, number, account } = input;
        const remembered = yield* known(repository, number, account, input.fresh);
        if (remembered instanceof Unread) return yield* Effect.fail(remembered);
        if (remembered !== undefined) return remembered;
        const key = keyOf(account, repository, number);
        const pending = reading.get(key);
        if (pending !== undefined) return yield* Deferred.await(pending);
        const now = yield* Clock.currentTimeMillis;
        const last = entries.get(key)?.pullRequest;
        const paused = pausedUntil.get(account) ?? 0;
        const allowed = spend(account, now);
        if (paused > now || (!allowed && !input.fresh)) {
          if (!entries.has(key)) {
            entries.set(key, { account, pullRequest: undefined, nextAt: now, failure: undefined });
          }
          return (
            last ??
            (yield* Effect.fail(
              new Unread({
                reason: `${account} has read its share of pull requests for now; this one is read later.`,
              }),
            ))
          );
        }
        const done = yield* Deferred.make<P, Unread>();
        reading.set(key, done);
        return yield* input.read.pipe(
          Effect.matchEffect({
            onSuccess: (pullRequest) => remember(repository, account, pullRequest),
            onFailure: (error) =>
              Effect.flatMap(failed(repository, number, account, error), Effect.fail),
          }),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              if (reading.get(key) === done) reading.delete(key);
              return Deferred.done(done, exit);
            }),
          ),
        );
      });

    /** Counts one read on the cadence `account` is about to make outside `read`, false when it has none left now. */
    const allow = (account: string) =>
      Effect.map(
        Clock.currentTimeMillis,
        (now) => (pausedUntil.get(account) ?? 0) <= now && spend(account, now),
      );

    return { read, remember, spend: allow };
  });
