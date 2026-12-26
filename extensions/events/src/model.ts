import { AccessLevel, AskedFrom, CallerKind } from "@unblock/contracts/caller";
import * as Schema from "effect/Schema";

export const MAX_STORED_EVENTS = 1_000;
/** The most events a stream reader may be behind before a fresh snapshot replaces them. */
export const STREAM_BUFFER = 256;
export const MAX_SUBSCRIPTIONS = 200;
export const MAX_PAYLOAD_BYTES = 16 * 1024;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 200;

export const EventId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
);
export type EventId = typeof EventId.Type;

export const SubscriptionId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
);
export type SubscriptionId = typeof SubscriptionId.Type;

export const Topic = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/),
).annotate({
  description: "Dot-separated lowercase event topic such as ci.failed, pr.merged or bot.mentioned.",
});
export type Topic = typeof Topic.Type;

export const TopicPattern = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(/^([a-z0-9][a-z0-9_-]*|\*|\*\*|#)(\.([a-z0-9][a-z0-9_-]*|\*|\*\*|#))*$/),
).annotate({
  description:
    "Topic or wildcard pattern such as ci.failed, ci.*, *.failed, or bot.# (exact segment, * wildcard, ** or # multi-segment).",
});
export type TopicPattern = typeof TopicPattern.Type;

export const MatchValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
export type MatchValue = typeof MatchValue.Type;

export const MatchFilter = Schema.Record(Schema.String, MatchValue);
export type MatchFilter = typeof MatchFilter.Type;

export const EventPayload = Schema.Record(Schema.String, Schema.Json);
export type EventPayload = typeof EventPayload.Type;

export const Source = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
);
export type Source = typeof Source.Type;

export const BusEvent = Schema.Struct({
  id: EventId,
  seq: Schema.Int,
  topic: Topic,
  source: Source,
  payload: EventPayload,
  correlationId: Schema.NullOr(Schema.String),
  idempotencyKey: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  /** The access level of whoever published it: it fires no automation that works above that. */
  level: Schema.optional(AccessLevel),
  /** The limited device whose person asked for it, so what it fires stays on this machine. */
  askedFrom: Schema.optional(AskedFrom),
  /** The thread whose agent published it. */
  thread: Schema.optional(Schema.String),
  /** The depth of the automation run whose command action published it. */
  runDepth: Schema.optional(Schema.Int),
});
export type BusEvent = typeof BusEvent.Type;

/** Who made a subscription, as the kernel named the caller. */
export const Subscriber = Schema.Struct({
  who: CallerKind,
  thread: Schema.optional(Schema.String),
  extension: Schema.optional(Schema.String),
});
export type Subscriber = typeof Subscriber.Type;

export const Subscription = Schema.Struct({
  id: SubscriptionId,
  pattern: TopicPattern,
  match: Schema.optional(MatchFilter),
  subscriber: Source,
  createdAt: Schema.String,
  createdBy: Schema.optional(Subscriber),
});
export type Subscription = typeof Subscription.Type;
