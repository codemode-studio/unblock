import { Command, Stream as SdkStream } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Engine from "./engine.ts";
import { matchesEvent } from "./match.ts";
import {
  BusEvent,
  EventPayload,
  MAX_LIST_LIMIT,
  DEFAULT_LIST_LIMIT,
  MatchFilter,
  Source,
  Subscription,
  SubscriptionId,
  Topic,
  TopicPattern,
} from "./model.ts";

const everyone = ["palette", "cli", "agent"] as const;
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const Publish = Command.make("events.publish", {
  title: "Publish an event",
  description:
    "Publishes a typed event onto the space event bus, persisting it to the log and firing matching automations and live subscribers.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    topic: Topic,
    payload: Schema.optional(EventPayload),
    source: Schema.optional(Source),
    correlationId: Schema.optional(
      Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(120)),
    ),
    idempotencyKey: Schema.optional(
      Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(160)),
    ),
  }),
  output: Schema.Struct({
    event: BusEvent,
    duplicate: Schema.Boolean,
  }),
});

const List = Command.make("events.list", {
  title: "List events",
  description: "Reads recent events from the space event log, filtered by topic pattern or match.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    pattern: Schema.optional(TopicPattern),
    source: Schema.optional(Source),
    match: Schema.optional(MatchFilter),
    afterSeq: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LIST_LIMIT })),
    ),
  }),
  output: Schema.Struct({
    events: Schema.Array(BusEvent),
    latestSeq: Schema.Int,
  }),
});

const Subscribe = Command.make("events.subscribe", {
  title: "Subscribe to an event topic",
  description: "Records a durable topic subscription for a bot, extension or workflow.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    pattern: TopicPattern,
    match: Schema.optional(MatchFilter),
    subscriber: Schema.optional(Source),
  }),
  output: Schema.Struct({
    subscription: Subscription,
    created: Schema.Boolean,
  }),
});

const Unsubscribe = Command.make("events.unsubscribe", {
  title: "Remove an event subscription",
  description: "Removes a previously registered event subscription by id.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    id: SubscriptionId,
  }),
  output: Schema.Struct({
    removed: Schema.Boolean,
  }),
});

const Subscriptions = Command.make("events.subscriptions", {
  title: "List event subscriptions",
  description: "Lists durable topic subscriptions registered in this space.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    subscriber: Schema.optional(Source),
    pattern: Schema.optional(TopicPattern),
  }),
  output: Schema.Struct({
    subscriptions: Schema.Array(Subscription),
  }),
});

const EventsStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    events: Schema.Array(BusEvent),
    latestSeq: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: BusEvent,
  }),
]);

const EventsStream = SdkStream.make("events.stream", {
  title: "Space event bus stream",
  access: "read",
  input: Schema.Struct({
    pattern: Schema.optional(TopicPattern),
    match: Schema.optional(MatchFilter),
    afterSeq: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LIST_LIMIT })),
    ),
  }),
  item: EventsStreamItem,
});

export const register = (engine: Deferred.Deferred<Engine.Engine>) =>
  Effect.gen(function* () {
    const ready = Deferred.await(engine);

    yield* Command.handle(Publish, (input, caller) =>
      Effect.flatMap(ready, (bus) =>
        bus
          .publish({
            topic: input.topic,
            source: input.source ?? caller.who ?? "person",
            payload: input.payload,
            correlationId: input.correlationId,
            idempotencyKey: input.idempotencyKey,
          })
          .pipe(Effect.mapError(explain)),
      ),
    );

    yield* Command.handle(List, (input) =>
      Effect.flatMap(ready, (bus) =>
        bus
          .list({
            pattern: input.pattern,
            source: input.source,
            match: input.match,
            afterSeq: input.afterSeq,
            limit: input.limit,
          })
          .pipe(Effect.mapError(explain)),
      ),
    );

    yield* Command.handle(Subscribe, (input, caller) =>
      Effect.flatMap(ready, (bus) =>
        bus
          .subscribe({
            pattern: input.pattern,
            match: input.match,
            subscriber: input.subscriber ?? caller.who ?? "person",
          })
          .pipe(Effect.mapError(explain)),
      ),
    );

    yield* Command.handle(Unsubscribe, (input) =>
      Effect.flatMap(ready, (bus) => bus.unsubscribe(input.id).pipe(Effect.mapError(explain))),
    );

const sent = (event: BusEvent) => ({
  sequence: event.seq,
  item: { kind: "event" as const, event },
});

    yield* Command.handle(Subscriptions, (input) =>
      Effect.flatMap(ready, (bus) =>
        bus
          .listSubscriptions({
            subscriber: input.subscriber,
            pattern: input.pattern,
          })
          .pipe(Effect.mapError(explain)),
      ),
    );

    yield* SdkStream.handle(EventsStream, (input, { after }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const bus = yield* ready;
          const subscription = yield* bus.subscribePubSub;
          const since = after ?? input.afterSeq;
          const limit = input.limit ?? DEFAULT_LIST_LIMIT;
          const { pattern, match } = input;
          const backlog =
            since === undefined
              ? yield* bus.list({ pattern, match, limit })
              : yield* bus.since({ pattern, match, afterSeq: since });
          const first = backlog.events.slice(0, limit);
          const rest = backlog.events.slice(limit);
          const lastOfPage = rest.length === 0 ? undefined : first.at(-1);
          const snapshot = Stream.succeed({
            sequence: lastOfPage?.seq ?? backlog.latestSeq,
            item: {
              kind: "snapshot" as const,
              events: first,
              latestSeq: backlog.latestSeq,
            },
          });
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (event) => event.seq > backlog.latestSeq && matchesEvent(event, pattern, match),
            ),
            Stream.map(sent),
          );
          return Stream.concat(Stream.concat(snapshot, Stream.fromIterable(rest.map(sent))), live);
        }),
      ),
    );
  });
