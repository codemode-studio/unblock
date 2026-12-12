import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as Cron from "../src/cron.ts";
import * as Kinds from "../src/kinds.ts";
import type * as Trigger from "../src/Trigger.ts";

const at = (iso: string) => Date.parse(iso);
const iso = (millis: number | null) => (millis === null ? null : new Date(millis).toISOString());

const cronNext = (expression: string, zone: string, after: string) => {
  const cron = Cron.parse(expression);
  if (typeof cron === "string") throw new Error(cron);
  return iso(Cron.nextAfter(cron, zone, at(after)));
};

/** Checks `trigger` at `checkedAt`, then says when it is next due after `after`. */
const scheduled = (
  trigger: Omit<Trigger.Trigger, "id" | "kind">,
  after: string,
  checkedAt = after,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(at(checkedAt));
      const checked = yield* Kinds.Schedule.implementation.check({
        id: "t1",
        kind: "schedule",
        ...trigger,
      });
      return iso((yield* Kinds.Schedule.implementation.nextAfter!(checked, at(after))) ?? null);
    }).pipe(Effect.provide(TestClock.layer())),
  );

const refusal = (trigger: Omit<Trigger.Trigger, "id" | "kind">, now: string) =>
  scheduled(trigger, now).then(
    () => "accepted",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("cron", () => {
  it("runs a weekday time in its own time zone, skipping the weekend", () => {
    expect(cronNext("0 9 * * 1-5", "Europe/Lisbon", "2026-12-11T10:00:00Z")).toBe(
      "2026-12-14T09:00:00.000Z",
    );
  });

  it("runs a time the clocks repeat when they fall back only once", () => {
    const zone = "America/New_York";
    expect(cronNext("30 1 * * *", zone, "2026-11-01T05:00:00Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(cronNext("30 1 * * *", zone, "2026-11-01T05:30:00Z")).toBe("2026-11-02T06:30:00.000Z");
  });

  it("runs a time the clocks skip when they spring forward once that day", () => {
    const zone = "America/New_York";
    const skipped = cronNext("30 2 * * *", zone, "2026-03-08T06:00:00Z");
    expect(skipped?.startsWith("2026-03-08")).toBe(true);
    expect(cronNext("30 2 * * *", zone, skipped!)).toBe("2026-03-09T06:30:00.000Z");
  });

  it("matches either the day or the weekday when both are restricted, as cron does", () => {
    expect(cronNext("0 0 13 * 5", "UTC", "2026-11-01T00:00:00Z")).toBe("2026-11-06T00:00:00.000Z");
    expect(cronNext("0 0 13 * 5", "UTC", "2026-11-12T00:00:00Z")).toBe("2026-11-13T00:00:00.000Z");
    expect(cronNext("*/15 * * * *", "UTC", "2026-11-12T00:07:00Z")).toBe(
      "2026-11-12T00:15:00.000Z",
    );
  });

  it("says which field is wrong", () => {
    expect(Cron.parse("61 * * * *")).toContain("minute");
    expect(Cron.parse("* * *")).toContain("five fields");
  });
});

describe("the schedule trigger", () => {
  it("runs a time of day on chosen weekdays in its time zone", async () => {
    expect(
      await scheduled(
        { timeOfDay: "09:00", weekdays: [1], timezone: "America/Los_Angeles" },
        "2026-07-03T17:00:00Z",
      ),
    ).toBe("2026-07-06T16:00:00.000Z");
  });

  it("runs once at its time and never again", async () => {
    expect(await scheduled({ once: "2026-12-24T09:00:00+01:00" }, "2026-12-01T00:00:00Z")).toBe(
      "2026-12-24T08:00:00.000Z",
    );
    expect(
      await scheduled(
        { once: "2026-12-24T09:00:00+01:00" },
        "2026-12-24T08:00:00Z",
        "2026-12-01T00:00:00Z",
      ),
    ).toBe(null);
  });

  it("refuses a schedule that would never run, saying why", async () => {
    const now = "2026-12-12T12:00:00Z";
    expect(await refusal({ once: "2026-12-11T09:00:00Z" }, now)).toContain("has passed");
    expect(await refusal({ cron: "0 0 31 2 *", timezone: "UTC" }, now)).toContain(
      "never comes due",
    );
    expect(await refusal({ everyMinutes: 5, timezone: "Mars/Olympus" }, now)).toContain(
      "not a time zone",
    );
    expect(await refusal({ once: "2026-12-12T12:00:00Z" }, now)).toContain("has passed");
    expect(await refusal({ cron: "0 0 29 2 *", timezone: "UTC" }, now)).toBe("accepted");
  });

  it("refuses a time zone that does not exist", async () => {
    const refused = await Effect.runPromise(
      Effect.flip(
        Kinds.Schedule.implementation.check({
          id: "t1",
          kind: "schedule",
          timeOfDay: "09:00",
          timezone: "Mars/Olympus",
        }),
      ),
    );
    expect(refused.message).toContain("not a time zone");
  });
});
