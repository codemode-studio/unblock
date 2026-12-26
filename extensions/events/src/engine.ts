import * as NodeCrypto from "node:crypto";

import type { AccessLevel, AskedFrom } from "@unblock/contracts/caller";
import { Collection, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { matchesEvent } from "./match.ts";
import {
  BusEvent,
  DEFAULT_LIST_LIMIT,
  type EventPayload,
  MAX_LIST_LIMIT,
  MAX_PAYLOAD_BYTES,
  MAX_STORED_EVENTS,
  MAX_SUBSCRIPTIONS,
  type MatchFilter,
  STREAM_BUFFER,
  type Subscriber,
  Subscription,
} from "./model.ts";

export const EventsCollection = Collection.make("events", {
  schema: BusEvent,
  key: "id",
  indexes: ["topic", "source", "seq", "idempotencyKey"],
});

export const SubscriptionsCollection = Collection.make("subscriptions", {
  schema: Subscription,
  key: "id",
  indexes: ["subscriber"],
});

export class Refused extends Schema.TaggedError<Refused>()("EventRefused", {
  message: Schema.String,
}) {}

export interface PublishInput {
  readonly topic: string;
  readonly source: string;
  readonly payload?: EventPayload | undefined;
  readonly correlationId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly level?: AccessLevel | undefined;
  readonly askedFrom?: AskedFrom | undefined;
  readonly thread?: string | undefined;
  readonly runDepth?: number | undefined;
}

export interface ListInput {
  readonly pattern?: string | undefined;
  readonly source?: string | undefined;
  readonly match?: MatchFilter | undefined;
  readonly afterSeq?: number | undefined;
  readonly limit?: number | undefined;
}

/** What a stream reader gets after its first snapshot: each event, or a snapshot when it fell behind. */
export type Live =
  | { readonly kind: "event"; readonly event: BusEvent }
  | {
      readonly kind: "snapshot";
      readonly events: ReadonlyArray<BusEvent>;
      readonly latestSeq: number;
    };

export interface SubscribeInput {
  readonly pattern: string;
  readonly match?: MatchFilter | undefined;
  readonly subscriber: string;
  readonly createdBy?: Subscriber | undefined;
}

export interface ListSubscriptionsInput {
  readonly subscriber?: string | undefined;
  readonly pattern?: string | undefined;
}

const mapStore = (error: Store.StoreError) => new Refused({ message: error.message });

const payloadBytes = (payload: EventPayload) =>
  new TextEncoder().encode(JSON.stringify(payload)).length;

const sortBySeq = (events: ReadonlyArray<BusEvent>) =>
  events.toSorted((left, right) => left.seq - right.seq);

export const make = (options: { readonly maxStoredEvents?: number | undefined } = {}) =>
  Effect.gen(function* () {
    const maxStored = options.maxStoredEvents ?? MAX_STORED_EVENTS;
    const events = yield* Store.collection(EventsCollection);
    const subscriptions = yield* Store.collection(SubscriptionsCollection);
    const seqStore = yield* Store.value("seq", Schema.Int);
    const gate = yield* Semaphore.make(1);
    const bus = yield* PubSub.unbounded<BusEvent>();
    const streamed = yield* PubSub.sliding<BusEvent>(STREAM_BUFFER);

    const currentSeq = Effect.gen(function* () {
      const stored = yield* seqStore.get.pipe(Effect.mapError(mapStore));
      if (Option.isSome(stored)) return stored.value;
      const all = yield* events.query().pipe(Effect.mapError(mapStore));
      let highest = 0;
      for (const each of all) {
        if (each.seq > highest) highest = each.seq;
      }
      return highest;
    });

    const publish = (input: PublishInput) =>
      Effect.gen(function* () {
        const result = yield* gate.withPermits(1)(
          Effect.gen(function* () {
            const payload: EventPayload = input.payload ?? {};
            const bytes = payloadBytes(payload);
            if (bytes > MAX_PAYLOAD_BYTES) {
              return yield* Effect.fail(
                new Refused({
                  message: `Event payload is ${bytes} bytes, exceeding the ${MAX_PAYLOAD_BYTES}-byte limit.`,
                }),
              );
            }

            if (input.idempotencyKey !== undefined) {
              const sameKey = yield* events
                .query({ idempotencyKey: input.idempotencyKey })
                .pipe(Effect.mapError(mapStore));
              const existing = sameKey.find((each) => each.topic === input.topic);
              if (existing !== undefined) {
                return { event: existing, duplicate: true } as const;
              }
            }

            const seq = (yield* currentSeq) + 1;
            const now = new Date(yield* Clock.currentTimeMillis).toISOString();
            const event: BusEvent = {
              id: `evt_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
              seq,
              topic: input.topic,
              source: input.source,
              payload,
              correlationId: input.correlationId ?? null,
              idempotencyKey: input.idempotencyKey ?? null,
              createdAt: now,
              ...(input.level === undefined ? {} : { level: input.level }),
              ...(input.askedFrom === undefined ? {} : { askedFrom: input.askedFrom }),
              ...(input.thread === undefined ? {} : { thread: input.thread }),
              ...(input.runDepth === undefined ? {} : { runDepth: input.runDepth }),
            };

            yield* events.put(event).pipe(Effect.mapError(mapStore));
            yield* seqStore.set(seq).pipe(Effect.mapError(mapStore));

            for (let stale = seq - maxStored; stale > 0; stale--) {
              const overflow = yield* events.query({ seq: stale }).pipe(Effect.mapError(mapStore));
              if (overflow.length === 0) break;
              for (const each of overflow) {
                yield* events.delete(each.id).pipe(Effect.mapError(mapStore));
              }
            }

            return { event, duplicate: false } as const;
          }),
        );
        if (!result.duplicate) {
          yield* PubSub.publish(bus, result.event);
          yield* PubSub.publish(streamed, result.event);
        }
        return result;
      });

    /**
     * Every stored event that matches, oldest first, and the sequence they are complete up to: one
     * published while this reads is either among them or after that sequence, never neither.
     */
    const matching = (input: ListInput) =>
      Effect.gen(function* () {
        const known = yield* currentSeq;
        const all = sortBySeq(
          yield* events
            .query(input.source === undefined ? {} : { source: input.source })
            .pipe(Effect.mapError(mapStore)),
        );
        return {
          events: all.filter((event) => {
            if (input.afterSeq !== undefined && event.seq <= input.afterSeq) return false;
            return matchesEvent(event, input.pattern, input.match);
          }),
          latestSeq: Math.max(known, all.at(-1)?.seq ?? 0),
        } as const;
      });

    const list = (input: ListInput = {}) =>
      Effect.map(matching(input), ({ events: found, latestSeq }) => {
        const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
        return {
          events: input.afterSeq === undefined ? found.slice(-limit) : found.slice(0, limit),
          latestSeq,
        } as const;
      });

    const subscribe = (input: SubscribeInput) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* subscriptions.query().pipe(Effect.mapError(mapStore));
          const same = existing.find(
            (each) =>
              each.subscriber === input.subscriber &&
              each.pattern === input.pattern &&
              JSON.stringify(each.match ?? null) === JSON.stringify(input.match ?? null) &&
              each.createdBy?.who === input.createdBy?.who &&
              each.createdBy?.thread === input.createdBy?.thread &&
              each.createdBy?.extension === input.createdBy?.extension,
          );
          if (same !== undefined) return { subscription: same, created: false } as const;
          if (existing.length >= MAX_SUBSCRIPTIONS) {
            return yield* Effect.fail(
              new Refused({
                message: `Cannot register more than ${MAX_SUBSCRIPTIONS} event subscriptions in one space.`,
              }),
            );
          }
          const subscription: Subscription = {
            id: `sub_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
            pattern: input.pattern,
            ...(input.match === undefined ? {} : { match: input.match }),
            subscriber: input.subscriber,
            createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
            ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
          };
          yield* subscriptions.put(subscription).pipe(Effect.mapError(mapStore));
          return { subscription, created: true } as const;
        }),
      );

    const unsubscribe = (id: string, mayRemove: (subscription: Subscription) => boolean) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          const found = yield* subscriptions.get(id).pipe(Effect.mapError(mapStore));
          if (Option.isNone(found)) return { removed: false } as const;
          if (!mayRemove(found.value)) {
            return yield* Effect.fail(
              new Refused({
                message: `Subscription ${id} was made by another caller. Whoever made it removes it, or a person at full access.`,
              }),
            );
          }
          yield* subscriptions.delete(id).pipe(Effect.mapError(mapStore));
          return { removed: true } as const;
        }),
      );

    const listSubscriptions = (input: ListSubscriptionsInput = {}) =>
      Effect.gen(function* () {
        const all = yield* subscriptions
          .query(input.subscriber === undefined ? {} : { subscriber: input.subscriber })
          .pipe(Effect.mapError(mapStore));
        const filtered =
          input.pattern === undefined ? all : all.filter((each) => each.pattern === input.pattern);
        return {
          subscriptions: filtered.toSorted((left, right) =>
            left.createdAt.localeCompare(right.createdAt),
          ),
        } as const;
      });

    /**
     * Subscribes to what is published from now on, and gives the matching events after a sequence.
     * A reader more than STREAM_BUFFER events behind loses them and gets a fresh snapshot in their
     * place, then the events after it, so one that stops reading is held no more than that.
     */
    const subscribeLive = Effect.map(
      PubSub.subscribe(streamed),
      (subscription) =>
        (input: Pick<ListInput, "pattern" | "match" | "limit"> & { readonly afterSeq: number }) => {
          let seen = input.afterSeq;
          return Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect((event): Effect.Effect<ReadonlyArray<Live>, Refused> => {
              if (event.seq <= seen) return Effect.succeed([]);
              if (event.seq === seen + 1) {
                seen = event.seq;
                return Effect.succeed(
                  matchesEvent(event, input.pattern, input.match) ? [{ kind: "event", event }] : [],
                );
              }
              return Effect.map(
                list({ pattern: input.pattern, match: input.match, limit: input.limit }),
                (fresh) => {
                  seen = Math.max(fresh.latestSeq, event.seq);
                  return [{ kind: "snapshot", ...fresh }];
                },
              );
            }),
            Stream.flattenIterable,
          );
        },
    );

    return {
      publish,
      list,
      /** Every matching event after `afterSeq`, however many: what a stream resumes with. */
      since: (input: ListInput & { readonly afterSeq: number }) => matching(input),
      subscribe,
      unsubscribe,
      listSubscriptions,
      /** Every event as it is published, none dropped: what automations fire from. */
      subscribePubSub: PubSub.subscribe(bus),
      subscribeLive,
    } as const;
  });

export type Engine = Effect.Success<ReturnType<typeof make>>;
