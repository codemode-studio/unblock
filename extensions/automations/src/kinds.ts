import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Cron from "./cron.ts";
import * as Trigger from "./trigger.ts";

const machineZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const isZone = (zone: string) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

const invalid = (message: string) => Effect.fail(new Trigger.Invalid({ message }));

const WHEN = ["everyMinutes", "timeOfDay", "cron", "once"] as const;
const TIME_OF_DAY = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const loadSchedule = Effect.promise(() => import("@unblock/orchestration/scheduledTasks/Schedule"));

const nextAfter = (trigger: Trigger.Trigger, after: number) =>
  Effect.gen(function* () {
    if (typeof trigger.cron === "string") {
      const parsed = Cron.parse(trigger.cron);
      return typeof parsed === "string"
        ? null
        : Cron.nextAfter(parsed, String(trigger.timezone ?? machineZone()), after);
    }
    const { nextScheduledRunAt } = yield* loadSchedule;
    const from = DateTime.makeZonedUnsafe(after, {
      timeZone: String(trigger.timezone ?? machineZone()),
    });
    const next =
      typeof trigger.everyMinutes === "number"
        ? nextScheduledRunAt({ type: "interval", everyMs: trigger.everyMinutes * 60_000 }, from)
        : typeof trigger.timeOfDay === "string"
          ? nextScheduledRunAt(
              {
                type: "fixed_time",
                timeOfDay: trigger.timeOfDay,
                ...(Array.isArray(trigger.weekdays)
                  ? { weekdays: trigger.weekdays.filter((day) => typeof day === "number") }
                  : {}),
              },
              from,
            )
          : typeof trigger.once === "string"
            ? nextScheduledRunAt({ type: "once", runAt: trigger.once }, from)
            : null;
    return next === null ? null : DateTime.toEpochMillis(next);
  });

const schedule = Effect.fnUntraced(function* (
  trigger: Trigger.Trigger,
): Effect.fn.Return<Trigger.Trigger, Trigger.Invalid> {
  const given = WHEN.filter((field) => trigger[field] !== undefined);
  if (given.length !== 1 || given[0] === undefined) {
    return yield* invalid(
      "A schedule trigger takes exactly one of everyMinutes, timeOfDay, cron or once.",
    );
  }
  const zone = trigger.timezone ?? machineZone();
  if (typeof zone !== "string" || !isZone(zone)) {
    return yield* invalid(`${String(zone)} is not a time zone. Name one such as Europe/Lisbon.`);
  }
  const kept = yield* shapeOf(trigger, given[0], zone);
  const next = yield* nextAfter(kept, yield* Clock.currentTimeMillis);
  if (next === null) {
    return yield* invalid(
      typeof kept.once === "string"
        ? `once is ${kept.once}, which has passed, so it would never run.`
        : `The cron ${String(kept.cron)} never comes due in ${zone} within eight years, so it would never run.`,
    );
  }
  return kept;
});

const shapeOf = Effect.fnUntraced(function* (
  trigger: Trigger.Trigger,
  when: (typeof WHEN)[number],
  zone: string,
): Effect.fn.Return<Trigger.Trigger, Trigger.Invalid> {
  switch (when) {
    case "everyMinutes": {
      const every = trigger.everyMinutes;
      if (typeof every !== "number" || !Number.isInteger(every) || every < 1) {
        return yield* invalid("everyMinutes is a whole number of minutes, 1 or more.");
      }
      return {
        id: trigger.id,
        kind: trigger.kind,
        everyMinutes: every,
        ...(trigger.timezone === undefined ? {} : { timezone: zone }),
      };
    }
    case "timeOfDay": {
      const { timeOfDay, weekdays } = trigger;
      if (typeof timeOfDay !== "string" || !TIME_OF_DAY.test(timeOfDay)) {
        return yield* invalid("timeOfDay is HH:MM on a 24-hour clock, such as 09:30.");
      }
      if (
        weekdays !== undefined &&
        (!Array.isArray(weekdays) ||
          weekdays.some(
            (day) => typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6,
          ))
      ) {
        return yield* invalid("weekdays are whole numbers from 0 (Sunday) to 6 (Saturday).");
      }
      return {
        id: trigger.id,
        kind: trigger.kind,
        timeOfDay,
        ...(weekdays === undefined ? {} : { weekdays }),
        timezone: zone,
      };
    }
    case "cron": {
      const { cron } = trigger;
      const parsed = typeof cron === "string" ? Cron.parse(cron) : "cron is a string.";
      if (typeof parsed === "string" || typeof cron !== "string")
        return yield* invalid(String(parsed));
      return { id: trigger.id, kind: trigger.kind, cron, timezone: zone };
    }
    case "once": {
      const { once } = trigger;
      if (
        typeof once !== "string" ||
        !ISO_WITH_OFFSET.test(once) ||
        Number.isNaN(Date.parse(once))
      ) {
        return yield* invalid(
          "once is an ISO date and time with an offset, such as 2026-12-24T09:00:00Z.",
        );
      }
      return { id: trigger.id, kind: trigger.kind, once };
    }
  }
});

export const Schedule: {
  readonly descriptor: Trigger.Descriptor;
  readonly implementation: Trigger.Implementation;
} = {
  descriptor: {
    kind: "schedule",
    title: "Schedule",
    description:
      "Every few minutes, at a time of day on chosen weekdays, by a cron expression, or once.",
    icon: "clock",
  },
  implementation: { check: schedule, nextAfter },
};

export const Manual: typeof Schedule = {
  descriptor: {
    kind: "manual",
    title: "Called with",
    typed: "un run",
    description: "Runs when automations.run is called, from the app, `un run` or an agent.",
    icon: "play",
    fields: [],
  },
  implementation: { check: (trigger) => Effect.succeed({ id: trigger.id, kind: trigger.kind }) },
};
