import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** The latest delivered text of a streaming assistant message or turn item. */
export type LiveText = LiveTextOf & {
  /** Rises each time an item's text stops extending its previous text. */
  readonly epoch: number;
};

type LiveTextOf =
  | {
      readonly target: "message";
      readonly threadId: ThreadId;
      readonly id: MessageId;
      readonly text: string;
      readonly occurredAt: DateTime.Utc;
      readonly updatedAt: DateTime.Utc;
    }
  | {
      readonly target: "turn-item";
      readonly threadId: ThreadId;
      readonly id: TurnItemId;
      /** The message an assistant_message item mirrors. */
      readonly messageId?: MessageId;
      readonly text: string;
      readonly occurredAt: DateTime.Utc;
      readonly updatedAt: DateTime.Utc;
    };

/**
 * What changed for one thread since a subscriber last pulled: each item's latest text. A message's
 * text waits for the next text of the turn item that mirrors it, so both come in one frame.
 */
export interface LiveTextFrame {
  readonly kind: "live-text";
  readonly texts: Arr.NonEmptyReadonlyArray<LiveText>;
}

export interface AssistantTextHubShape {
  /**
   * Keeps a delivered streaming snapshot as its item's latest text, owned by the run attempt
   * that delivered it, and forgets the item on its final snapshot. Refuses a delivery to an item
   * something else closed. Returns the text it evicted to stay within its bound.
   */
  readonly deliver: (input: {
    readonly attemptId: RunAttemptId;
    readonly event: ProviderAdapter.ProviderAdapterV2Event;
    readonly occurredAt: DateTime.Utc;
  }) => Effect.Effect<LiveText | undefined>;
  /**
   * Registers a run attempt's ingestion, which stores an item of its own when told that the hub
   * evicted it.
   */
  readonly track: (
    attemptId: RunAttemptId,
    evicted: (key: string) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  /** Forgets every item the attempt owns, when its ingestion ends. */
  readonly release: (attemptId: RunAttemptId) => Effect.Effect<void>;
  /** Waits until every tracked ingestion has ended. */
  readonly drained: Effect.Effect<void>;
  /** The record with the latest text delivered for it, while it is streaming. */
  readonly withLatestText: <R extends OrchestrationV2ConversationMessage | OrchestrationV2TurnItem>(
    record: R,
  ) => R;
  /**
   * The record that closes a streaming item, given the latest text delivered for it. From then on
   * the item takes no more text: nothing later is shown, held or stored as streaming.
   */
  readonly close: <R extends OrchestrationV2ConversationMessage | OrchestrationV2TurnItem>(
    record: R,
  ) => R;
  /** Whether the event is streaming text for an item that was closed. */
  readonly refuses: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean;
  /** The item's latest text, or its final text for a while after it settled. */
  readonly latest: (
    threadId: ThreadId,
    target: LiveText["target"],
    id: string,
  ) => LiveText | undefined;
  readonly holds: (threadId: ThreadId) => boolean;
  /** Registers at once, so nothing delivered after this returns is missed. */
  readonly subscribe: (
    threadId: ThreadId,
  ) => Effect.Effect<Stream.Stream<LiveTextFrame>, never, Scope.Scope>;
}

export class AssistantTextHub extends Context.Service<AssistantTextHub, AssistantTextHubShape>()(
  "un/orchestration/AssistantTextHub",
) {}

const MAX_LIVE_TEXTS = 64;
const MAX_SETTLED_TEXTS = 16;
const MAX_CLOSED_TEXTS = 1024;

interface Entry {
  readonly text: LiveText;
  readonly attemptId: RunAttemptId;
}

interface Owner {
  readonly evicted: (key: string) => Effect.Effect<void>;
  readonly ended: Deferred.Deferred<void>;
}

interface Subscriber {
  readonly changed: Set<string>;
  readonly wake: Queue.Queue<void>;
}

const keyOf = (threadId: ThreadId, target: LiveText["target"], id: string) =>
  `${threadId}\u0000${target}\u0000${id}`;

const recordKeyOf = (
  record: OrchestrationV2ConversationMessage | OrchestrationV2TurnItem,
): string | undefined =>
  "role" in record
    ? record.role === "assistant"
      ? keyOf(record.threadId, "message", record.id)
      : undefined
    : record.type === "assistant_message" || record.type === "reasoning"
      ? keyOf(record.threadId, "turn-item", record.id)
      : undefined;

const textOf = (
  event: ProviderAdapter.ProviderAdapterV2Event,
): { readonly key: string; readonly streaming: boolean; readonly text: string } | undefined => {
  if (event.type === "message.updated" && event.message.role === "assistant") {
    const { message } = event;
    return {
      key: keyOf(message.threadId, "message", message.id),
      streaming: message.streaming,
      text: message.text,
    };
  }
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  ) {
    const item = event.turnItem;
    return {
      key: keyOf(item.threadId, "turn-item", item.id),
      streaming: item.streaming,
      text: item.text,
    };
  }
  return undefined;
};

/** The longest a delivered streaming text stays unstored. */
export const STORE_DELIVERED_TEXT_WITHIN_MILLIS = 30_000;

/**
 * What one run attempt's ingestion has stored of its streaming assistant text. An item's first
 * streaming snapshot is stored, and so is one that does not extend the item's previous one; later
 * ones only reach the hub until they are due, at most `STORE_DELIVERED_TEXT_WITHIN_MILLIS` after
 * the first of them, or the hub evicts the item.
 */
export const makeLedger = () => {
  const delivered = new Map<string, string>();
  const unstored = new Map<
    string,
    { readonly event: ProviderAdapter.ProviderAdapterV2Event; readonly dueAt: number }
  >();
  const heldText = (event: ProviderAdapter.ProviderAdapterV2Event) => {
    const text = textOf(event);
    if (text === undefined || !text.streaming) return undefined;
    const previous = delivered.get(text.key);
    return previous !== undefined && text.text.startsWith(previous) ? text : undefined;
  };
  return {
    /** Whether the delivered event only reaches the hub, which it then waits to be stored. */
    holds: (event: ProviderAdapter.ProviderAdapterV2Event, now: number) => {
      const text = heldText(event);
      if (text === undefined) return false;
      const dueAt = unstored.get(text.key)?.dueAt ?? now + STORE_DELIVERED_TEXT_WITHIN_MILLIS;
      unstored.set(text.key, { event, dueAt });
      delivered.set(text.key, text.text);
      return true;
    },
    /** Whether a delivery of the event would only reach the hub. */
    wouldHold: (event: ProviderAdapter.ProviderAdapterV2Event) => heldText(event) !== undefined,
    stored: (event: ProviderAdapter.ProviderAdapterV2Event) => {
      const text = textOf(event);
      if (text === undefined) return;
      unstored.delete(text.key);
      if (text.streaming) delivered.set(text.key, text.text);
      else delivered.delete(text.key);
    },
    evicted: (key: string) => {
      const entry = unstored.get(key);
      if (entry !== undefined) unstored.set(key, { ...entry, dueAt: 0 });
    },
    nextDueAt: (): number | null => {
      let next: number | null = null;
      for (const { dueAt } of unstored.values())
        next = next === null ? dueAt : Math.min(next, dueAt);
      return next;
    },
    /** Takes the events due by `now`, or every one. */
    takeDue: (now = Infinity): ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> => {
      const due: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      for (const [key, { event, dueAt }] of unstored) {
        if (dueAt > now) continue;
        unstored.delete(key);
        due.push(event);
      }
      return due;
    },
  };
};

const liveTextOf = (
  event: ProviderAdapter.ProviderAdapterV2Event,
  occurredAt: DateTime.Utc,
): { readonly text: LiveTextOf; readonly streaming: boolean } | undefined => {
  if (event.type === "message.updated" && event.message.role === "assistant") {
    const { message } = event;
    return {
      streaming: message.streaming,
      text: {
        target: "message",
        threadId: message.threadId,
        id: message.id,
        text: message.text,
        occurredAt,
        updatedAt: message.updatedAt,
      },
    };
  }
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  ) {
    const item = event.turnItem;
    return {
      streaming: item.streaming,
      text: {
        target: "turn-item",
        threadId: item.threadId,
        id: item.id,
        ...(item.type === "assistant_message" ? { messageId: item.messageId } : {}),
        text: item.text,
        occurredAt,
        updatedAt: item.updatedAt,
      },
    };
  }
  return undefined;
};

const isNonEmpty = <A>(items: ReadonlyArray<A>): items is Arr.NonEmptyReadonlyArray<A> =>
  items.length > 0;

const setBounded = <V>(map: Map<string, V>, key: string, value: V, max: number) => {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return undefined;
  const [oldestKey, oldest] = map.entries().next().value!;
  map.delete(oldestKey);
  return [oldestKey, oldest] as const;
};

export const make = Effect.sync((): AssistantTextHubShape => {
  const entries = new Map<string, Entry>();
  const settled = new Map<string, LiveText>();
  const closed = new Map<string, true>();
  const subscribers = new Map<ThreadId, Set<Subscriber>>();
  const owners = new Map<RunAttemptId, Owner>();

  const settle = (key: string, text: LiveText) => {
    entries.delete(key);
    setBounded(settled, key, text, MAX_SETTLED_TEXTS);
  };

  const changed = (text: LiveText, key: string) => {
    const wakes = text.target !== "message" || !hasMirror(text);
    return Effect.forEach(
      subscribers.get(text.threadId) ?? [],
      (subscriber) => {
        subscriber.changed.add(key);
        return wakes ? Queue.offer(subscriber.wake, undefined) : Effect.void;
      },
      { discard: true },
    );
  };

  const hasMirror = (message: LiveText) => {
    for (const { text } of entries.values()) {
      if (
        text.target === "turn-item" &&
        text.messageId === message.id &&
        text.threadId === message.threadId
      )
        return true;
    }
    return false;
  };

  return {
    deliver: ({ attemptId, event, occurredAt }) =>
      Effect.suspend(() => {
        const live = liveTextOf(event, occurredAt);
        if (live === undefined) return Effect.undefined;
        const key = keyOf(live.text.threadId, live.text.target, live.text.id);
        if (closed.has(key)) return Effect.undefined;
        const previous = entries.get(key)?.text ?? settled.get(key);
        const text: LiveText = {
          ...live.text,
          epoch:
            previous === undefined
              ? 0
              : live.text.text.startsWith(previous.text)
                ? previous.epoch
                : previous.epoch + 1,
        };
        if (!live.streaming) {
          settle(key, text);
          return Effect.undefined;
        }
        settled.delete(key);
        const evicted = setBounded(entries, key, { text, attemptId }, MAX_LIVE_TEXTS);
        if (evicted === undefined) return Effect.as(changed(text, key), undefined);
        const [evictedKey, evictedEntry] = evicted;
        settle(evictedKey, evictedEntry.text);
        return changed(text, key).pipe(
          Effect.andThen(owners.get(evictedEntry.attemptId)?.evicted(evictedKey) ?? Effect.void),
          Effect.as(evictedEntry.text),
        );
      }),
    track: (attemptId, evicted) =>
      Effect.map(Deferred.make<void>(), (ended) => {
        owners.set(attemptId, { evicted, ended });
      }),
    release: (attemptId) =>
      Effect.suspend(() => {
        for (const [key, entry] of entries) {
          if (entry.attemptId === attemptId) settle(key, entry.text);
        }
        const owner = owners.get(attemptId);
        owners.delete(attemptId);
        return owner === undefined ? Effect.void : Deferred.succeed(owner.ended, undefined);
      }),
    drained: Effect.suspend(() =>
      Effect.forEach(owners.values(), (owner) => Deferred.await(owner.ended), { discard: true }),
    ),
    withLatestText: (record) => {
      const key = recordKeyOf(record);
      if (key === undefined || !("streaming" in record) || !record.streaming) return record;
      const latest = entries.get(key)?.text ?? settled.get(key);
      return latest === undefined ? record : { ...record, text: latest.text };
    },
    close: (record) => {
      const key = recordKeyOf(record);
      if (key === undefined || !("streaming" in record) || record.streaming) return record;
      setBounded(closed, key, true, MAX_CLOSED_TEXTS);
      const entry = entries.get(key);
      if (entry !== undefined) settle(key, entry.text);
      const latest = entry?.text ?? settled.get(key);
      return latest === undefined ? record : { ...record, text: latest.text };
    },
    refuses: (event) => {
      const text = textOf(event);
      return text !== undefined && text.streaming && closed.has(text.key);
    },
    latest: (threadId, target, id) => {
      const key = keyOf(threadId, target, id);
      return entries.get(key)?.text ?? settled.get(key);
    },
    holds: (threadId) => {
      for (const entry of entries.values()) {
        if (entry.text.threadId === threadId) return true;
      }
      return false;
    },
    subscribe: (threadId) =>
      Effect.gen(function* () {
        const subscriber: Subscriber = {
          changed: new Set(),
          wake: yield* Queue.sliding<void>(1),
        };
        const threadSubscribers = subscribers.get(threadId) ?? new Set<Subscriber>();
        threadSubscribers.add(subscriber);
        subscribers.set(threadId, threadSubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            threadSubscribers.delete(subscriber);
            if (threadSubscribers.size === 0 && subscribers.get(threadId) === threadSubscribers) {
              subscribers.delete(threadId);
            }
          }),
        );
        const nextFrame = Effect.gen(function* () {
          while (true) {
            yield* Queue.take(subscriber.wake);
            const latest: Array<LiveText> = [];
            for (const key of subscriber.changed) {
              const entry = entries.get(key);
              if (entry !== undefined) latest.push(entry.text);
            }
            subscriber.changed.clear();
            if (isNonEmpty(latest))
              return { kind: "live-text", texts: latest } satisfies LiveTextFrame;
          }
        });
        return Stream.fromEffectRepeat(nextFrame);
      }),
  };
});

export const layer = Layer.effect(AssistantTextHub, Effect.map(make, AssistantTextHub.of));
