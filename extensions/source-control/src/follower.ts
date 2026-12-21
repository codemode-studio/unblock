import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Schedule from "./schedule.ts";

export type Item<A> =
  | { readonly _tag: "pullRequest"; readonly pullRequest: A }
  | { readonly _tag: "unavailable"; readonly reason: string };

/** One thing to follow: how to read it, and who serves it. */
export interface Target<A, Owner> {
  readonly owner: Owner;
  /** Why following ended, for when its owner goes. */
  readonly stopped: string;
  readonly read: Effect.Effect<A, { readonly reason: string }>;
}

interface Entry<A, Owner> {
  readonly owner: Owner;
  readonly stopped: string;
  readonly latest: SubscriptionRef.SubscriptionRef<Option.Option<Item<A>>>;
  readonly wake: Queue.Queue<void>;
  readonly scope: Scope.Closeable;
  users: number;
  /** When the latest read began. */
  readAt: number | undefined;
}

/** A refresh within this long of the latest read is answered from it. */
const FRESH_MS = 10_000;
const RECENT_MAX = 32;

const reasonOf = (cause: Cause.Cause<{ readonly reason: string }>) => {
  const error = Cause.findErrorOption(cause);
  return Option.isSome(error)
    ? error.value.reason
    : `Unblock could not read this pull request: ${String(Cause.squash(cause))}`;
};

/**
 * Reads each followed thing while someone subscribes, on the cadence
 * `schedule.ts` gives, publishing a change only when the read differs.
 */
export const make = <A extends Schedule.Read, Owner>(scope: Scope.Scope) => {
  const following = new Map<string, Entry<A, Owner>>();
  const recent = new Map<
    string,
    {
      readonly owner: Owner;
      readonly item: Extract<Item<A>, { readonly _tag: "pullRequest" }>;
      readonly readAt: number;
    }
  >();
  const taking = Semaphore.makeUnsafe(1);

  const rememberRecent = (
    key: string,
    owner: Owner,
    item: Extract<Item<A>, { readonly _tag: "pullRequest" }>,
    readAt: number,
  ) => {
    recent.delete(key);
    recent.set(key, { owner, item, readAt });
    if (recent.size > RECENT_MAX) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  };

  const start = (key: string, target: Target<A, Owner>) =>
    Effect.gen(function* () {
      const own = yield* Scope.fork(scope);
      const cached = recent.get(key);
      const initial = cached !== undefined && cached.owner === target.owner ? cached : undefined;
      const latest = yield* SubscriptionRef.make(
        initial !== undefined ? Option.some<Item<A>>(initial.item) : Option.none<Item<A>>(),
      );
      const wake = yield* Queue.sliding<void>(1);
      const entry: Entry<A, Owner> = {
        owner: target.owner,
        stopped: target.stopped,
        latest,
        wake,
        scope: own,
        users: 1,
        readAt: initial?.readAt,
      };
      following.set(key, entry);
      const publish = (item: Item<A>, readAt?: number) =>
        SubscriptionRef.update(latest, (previous) =>
          Option.isSome(previous) && JSON.stringify(previous.value) === JSON.stringify(item)
            ? previous
            : Option.some(item),
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (item._tag === "pullRequest") {
                rememberRecent(key, entry.owner, item, readAt ?? entry.readAt ?? 0);
              }
            }),
          ),
        );
      let failedWait: number | undefined;
      const once = Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        entry.readAt = startedAt;
        return yield* target.read.pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.as(publish({ _tag: "unavailable", reason: reasonOf(cause) }), () => {
                    failedWait = Schedule.backoff(failedWait);
                    return failedWait;
                  }),
            onSuccess: (pullRequest) =>
              Effect.as(publish({ _tag: "pullRequest", pullRequest }, startedAt), (now: number) => {
                failedWait = undefined;
                return Schedule.nextRead(pullRequest, now);
              }),
          }),
        );
      });
      yield* Effect.forkIn(
        Effect.gen(function* () {
          if (initial !== undefined) {
            const now = yield* Clock.currentTimeMillis;
            const remaining = FRESH_MS - (now - initial.readAt);
            if (remaining > 0) {
              yield* Effect.raceFirst(Queue.take(wake), Effect.sleep(remaining));
            }
          }
          yield* Effect.forever(
            Effect.gen(function* () {
              const wait = (yield* once)(yield* Clock.currentTimeMillis);
              const woken = Queue.take(wake);
              yield* wait === null ? woken : Effect.raceFirst(woken, Effect.sleep(wait));
            }),
          );
        }),
        own,
      );
      return entry;
    });

  const take = (key: string, target: Target<A, Owner>) =>
    Semaphore.withPermits(
      taking,
      1,
    )(
      Effect.suspend(() => {
        const existing = following.get(key);
        if (existing === undefined) return start(key, target);
        existing.users++;
        return Effect.succeed(existing);
      }),
    );

  const release = (key: string, entry: Entry<A, Owner>) =>
    Effect.suspend(() => {
      entry.users--;
      if (entry.users > 0) return Effect.void;
      if (following.get(key) === entry) following.delete(key);
      return Scope.close(entry.scope, Exit.void).pipe(
        Effect.andThen(Effect.logDebug("Stopped following, as nobody subscribes")),
        Effect.annotateLogs({ followed: key }),
      );
    });

  return {
    /** The items read for `key`, while the stream runs: the latest, then each change. */
    follow: (key: string, target: Target<A, Owner>) =>
      EffectStream.unwrap(
        Effect.map(
          Effect.acquireRelease(take(key, target), (entry) => release(key, entry)),
          (entry) =>
            SubscriptionRef.changes(entry.latest).pipe(
              EffectStream.filter(Option.isSome),
              EffectStream.map((item) => item.value),
            ),
        ),
      ),
    /** Reads `key` now, when someone follows it and either `force` is set or its latest read began ten seconds ago or more. */
    refresh: (key: string, options?: { readonly force?: boolean }) =>
      Effect.gen(function* () {
        const entry = following.get(key);
        if (entry === undefined) {
          if (options?.force === true) recent.delete(key);
          return;
        }
        if (options?.force !== true) {
          const now = yield* Clock.currentTimeMillis;
          if (entry.readAt !== undefined && now - entry.readAt < FRESH_MS) return;
        }
        yield* Queue.offer(entry.wake, undefined);
      }),
    /** Ends following everything whose owner is gone; its subscribers get why. */
    stop: (gone: (owner: Owner) => boolean) =>
      Effect.gen(function* () {
        for (const [key, entry] of recent) {
          if (gone(entry.owner)) recent.delete(key);
        }
        yield* Effect.forEach(
          [...following].filter(([, entry]) => gone(entry.owner)),
          ([key, entry]) =>
            Effect.gen(function* () {
              if (following.get(key) === entry) following.delete(key);
              yield* Scope.close(entry.scope, Exit.void);
              yield* SubscriptionRef.set(
                entry.latest,
                Option.some<Item<A>>({ _tag: "unavailable", reason: entry.stopped }),
              );
            }),
          { discard: true },
        );
      }),
  };
};
