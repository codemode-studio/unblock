import type {
  MessageId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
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

/** What changed for one thread since a subscriber last pulled: each item's latest text. */
export interface LiveTextFrame {
  readonly kind: "live-text";
  readonly texts: Arr.NonEmptyReadonlyArray<LiveText>;
}

export interface AssistantTextHubShape {
  /**
   * Keeps a delivered streaming snapshot as its item's latest text, owned by the run attempt
   * that delivered it, and forgets the item on its final snapshot. Returns the text it evicted
   * to stay within its bound.
   */
  readonly deliver: (input: {
    readonly attemptId: RunAttemptId;
    readonly event: ProviderAdapter.ProviderAdapterV2Event;
    readonly occurredAt: DateTime.Utc;
  }) => Effect.Effect<LiveText | undefined>;
  /** Forgets every item the attempt owns, when its ingestion ends. */
  readonly release: (attemptId: RunAttemptId) => Effect.Effect<void>;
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

interface Entry {
  readonly text: LiveText;
  readonly attemptId: RunAttemptId;
}

interface Subscriber {
  readonly changed: Set<string>;
  readonly wake: Queue.Queue<void>;
}

const keyOf = (threadId: ThreadId, target: LiveText["target"], id: string) =>
  `${threadId}\u0000${target}\u0000${id}`;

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
  const subscribers = new Map<ThreadId, Set<Subscriber>>();

  const settle = (key: string, text: LiveText) => {
    entries.delete(key);
    setBounded(settled, key, text, MAX_SETTLED_TEXTS);
  };

  const changed = (threadId: ThreadId, key: string) =>
    Effect.forEach(
      subscribers.get(threadId) ?? [],
      (subscriber) => {
        subscriber.changed.add(key);
        return Queue.offer(subscriber.wake, undefined);
      },
      { discard: true },
    );

  return {
    deliver: ({ attemptId, event, occurredAt }) =>
      Effect.suspend(() => {
        const live = liveTextOf(event, occurredAt);
        if (live === undefined) return Effect.undefined;
        const key = keyOf(live.text.threadId, live.text.target, live.text.id);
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
        if (evicted !== undefined) settle(evicted[0], evicted[1].text);
        return Effect.as(changed(text.threadId, key), evicted?.[1].text);
      }),
    release: (attemptId) =>
      Effect.sync(() => {
        for (const [key, entry] of entries) {
          if (entry.attemptId === attemptId) settle(key, entry.text);
        }
      }),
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
