import * as AutomationsTrigger from "@unblock/extension-automations/trigger";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { matchesEvent } from "./match.ts";
import { type BusEvent, MatchFilter, TopicPattern } from "./model.ts";

const isTopicPattern = Schema.is(TopicPattern);
const isMatchFilter = Schema.is(MatchFilter);

const ALLOWED_FIELDS = new Set(["id", "kind", "topic", "match"]);

const invalid = (message: string) => Effect.fail(new AutomationsTrigger.Invalid({ message }));

export const checkTrigger = Effect.fnUntraced(function* (
  trigger: AutomationsTrigger.Trigger,
): Effect.fn.Return<AutomationsTrigger.Trigger, AutomationsTrigger.Invalid> {
  for (const [key, value] of Object.entries(trigger)) {
    if (value !== undefined && !ALLOWED_FIELDS.has(key)) {
      return yield* invalid(
        `Unknown events.topic trigger field ${key}. Allowed fields are topic and match.`,
      );
    }
  }
  if (typeof trigger.topic !== "string" || !isTopicPattern(trigger.topic)) {
    return yield* invalid(
      "topic must be a lowercase dot-separated pattern such as ci.failed, ci.*, or bot.#.",
    );
  }
  const kept: Record<string, Schema.Json> = {
    id: trigger.id,
    kind: trigger.kind,
    topic: trigger.topic,
  };
  if (trigger.match !== undefined) {
    if (
      typeof trigger.match !== "object" ||
      trigger.match === null ||
      Array.isArray(trigger.match) ||
      !isMatchFilter(trigger.match)
    ) {
      return yield* invalid(
        "match must be an object mapping payload field names to string, number or boolean values.",
      );
    }
    const entries = Object.entries(trigger.match).filter(([key]) => key.trim().length > 0);
    if (entries.length > 0) {
      kept.match = Object.fromEntries(entries);
    }
  }
  return kept as AutomationsTrigger.Trigger;
});

export const matchEventForArmed = (
  armed: AutomationsTrigger.Armed,
  event: BusEvent,
): AutomationsTrigger.Firing | undefined => {
  const topic = typeof armed.trigger.topic === "string" ? armed.trigger.topic : undefined;
  if (topic === undefined) return undefined;
  const match =
    armed.trigger.match !== undefined && isMatchFilter(armed.trigger.match)
      ? armed.trigger.match
      : undefined;
  if (!matchesEvent(event, topic, match)) return undefined;
  return {
    automationId: armed.automationId,
    triggerId: armed.trigger.id,
    eventKey: event.id,
    level: event.level,
    askedFrom: event.askedFrom,
    thread: event.thread,
    runDepth: event.runDepth,
    data: {
      id: event.id,
      seq: event.seq,
      topic: event.topic,
      source: event.source,
      payload: event.payload,
      correlationId: event.correlationId,
      createdAt: event.createdAt,
    },
  };
};

export const make = (
  subscribeEvents: Effect.Effect<PubSub.Subscription<BusEvent>, never, Scope.Scope>,
): {
  readonly descriptor: AutomationsTrigger.Descriptor;
  readonly implementation: AutomationsTrigger.Implementation;
} => ({
  descriptor: {
    kind: "events.topic",
    title: "Event topic",
    description:
      "When a space event matches a topic pattern (such as ci.failed, ci.* or bot.#) and optional key-value payload match.",
    icon: "automations",
    fields: [
      {
        name: "topic",
        label: "Topic",
        kind: "text",
        required: true,
        placeholder: "ci.failed or ci.*",
      },
      {
        name: "match",
        label: "Match",
        kind: "key-value",
        placeholder: "repo=donnes/monodrive",
      },
    ],
  },
  implementation: {
    check: checkTrigger,
    follow: (armed, fire) =>
      Effect.gen(function* () {
        const current = yield* Ref.make<ReadonlyArray<AutomationsTrigger.Armed>>([]);
        const ready = yield* Deferred.make<void>();
        const subscription = yield* subscribeEvents;
        yield* armed.pipe(
          Stream.runForEach((list) =>
            Ref.set(current, list).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
          ),
          Effect.forkScoped,
        );
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              yield* Deferred.await(ready);
              for (const each of yield* Ref.get(current)) {
                const firing = matchEventForArmed(each, event);
                if (firing !== undefined) yield* fire(firing);
              }
            }),
          ),
          Effect.forkScoped,
        );
      }),
  },
});
