import * as AutomationsTrigger from "@unblock/extension-automations/trigger";
import type { Caller } from "@unblock/contracts/caller";
import { Command, Stream as SdkStream } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Engine from "./engine.ts";
import { matchesEvent } from "./match.ts";
import {
  BusEvent,
  DEFAULT_LIST_LIMIT,
  EventPayload,
  MAX_LIST_LIMIT,
  MatchFilter,
  Source,
  type Subscriber,
  Subscription,
  SubscriptionId,
  Topic,
  TopicPattern,
} from "./model.ts";

const everyone = ["palette", "cli", "agent"] as const;
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const MAX_SOURCE = 120;

const isExtension = (caller: Caller): caller is Caller & { readonly extension: string } =>
  caller.extension !== undefined && caller.thread === undefined;

/**
 * An extension's events come from it by its id. Anyone else's say who published them before the
 * name they gave, with a colon no extension's id has, so none passes for an extension's.
 */
const sourceFor = (caller: Caller, given: string | undefined) => {
  if (isExtension(caller)) return Effect.succeed(caller.extension);
  const publisher = `${caller.who ?? "person"}:`;
  const room = MAX_SOURCE - publisher.length;
  return given !== undefined && given.length > room
    ? Effect.fail(
        new Command.Failure({
          reason: `source can be at most ${room} characters here, since ${publisher} goes before it.`,
        }),
      )
    : Effect.succeed(`${publisher}${given ?? "unnamed"}`);
};

const subscriberOf = (caller: Caller): Subscriber => ({
  who: caller.who ?? "person",
  ...(caller.thread === undefined ? {} : { thread: caller.thread }),
  ...(caller.extension === undefined ? {} : { extension: caller.extension }),
});

const isPersonAtFullAccess = (caller: Caller) =>
  (caller.who ?? "person") === "person" &&
  caller.thread === undefined &&
  caller.level === "full-access";

const madeBy = (caller: Caller, subscription: Subscription) => {
  const by = subscriberOf(caller);
  const made = subscription.createdBy;
  return (
    made !== undefined &&
    made.who === by.who &&
    made.thread === by.thread &&
    made.extension === by.extension
  );
};

const Publish = Command.make("events.publish", {
  title: "Publish an event",
  description:
    "Publishes an event to the space bus and its log, firing live subscribers and matching automations at or below the caller's access level. source gets the caller's kind first, as agent:ci.",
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
  description:
    "Removes an event subscription the caller made; a person at full access removes any.",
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

const sent = (event: BusEvent) => ({
  sequence: event.seq,
  item: { kind: "event" as const, event },
});

export const register = (engine: Deferred.Deferred<Engine.Engine>) =>
  Effect.gen(function* () {
    const ready = Deferred.await(engine);

    yield* Command.handle(Publish, (input, caller) =>
      Effect.gen(function* () {
        const source = yield* sourceFor(caller, input.source);
        const bus = yield* ready;
        return yield* bus
          .publish({
            topic: input.topic,
            source,
            payload: input.payload,
            correlationId: input.correlationId,
            idempotencyKey: input.idempotencyKey,
            level: caller.level,
            thread: caller.thread,
            runDepth: yield* AutomationsTrigger.RunDepth,
          })
          .pipe(Effect.mapError(explain));
      }),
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
            createdBy: subscriberOf(caller),
          })
          .pipe(Effect.mapError(explain)),
      ),
    );

    yield* Command.handle(Unsubscribe, (input, caller) =>
      Effect.flatMap(ready, (bus) =>
        bus
          .unsubscribe(
            input.id,
            (subscription) => isPersonAtFullAccess(caller) || madeBy(caller, subscription),
          )
          .pipe(Effect.mapError(explain)),
      ),
    );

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
