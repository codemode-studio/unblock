import * as NodeFS from "node:fs";

import { afterEach, expect, it } from "vite-plus/test";

import { MAX_SNOOZE_PRESETS, SnoozePresets } from "../src/snooze.ts";

interface Day {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

interface Times {
  readonly momentAt: (date: Day, minutes: number, now: number) => number | null;
  readonly readClock: (text: string) => { minutes?: number; error?: string };
  readonly maxSnoozeOptions: number;
  readonly snoozeDefaults: ReadonlyArray<object>;
  readonly snoozeTimes: (
    now: number,
    options?: ReadonlyArray<object>,
  ) => ReadonlyArray<{ id: string; title: string; when: string; until: Date }>;
  readonly snoozeUntil: (entry: object, now: number) => Date;
}

const source = new URL("../../../apps/app/views/time.js", import.meta.url);

const load = (hour24: boolean) => {
  const module: { exports?: Times } = {};
  new Function("module", "require", NodeFS.readFileSync(source, "utf8"))(module, () => () => ({
    hour24,
    weekStart: 0,
  }));
  return module.exports!;
};

const zone = process.env.TZ;
const inZone = (name: string) => {
  process.env.TZ = name;
};
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const rows = (times: Times, now: string, options?: ReadonlyArray<object>) =>
  times
    .snoozeTimes(Date.parse(now), options)
    .map(({ title, when, until }) => [title, when, until.toISOString()]);

it("knows the setting's defaults and limit where the kernel hasn't answered", () => {
  const times = load(true);
  expect(times.snoozeDefaults).toEqual(SnoozePresets.default);
  expect(times.maxSnoozeOptions).toBe(MAX_SNOOZE_PRESETS);
});

it("offers the default times soonest first, on the person's clock, without one already past", () => {
  inZone("America/Los_Angeles");
  expect(rows(load(true), "2026-12-30T18:00:30.000Z")).toEqual([
    ["In 1 hour", "11:00", "2026-12-30T19:00:30.000Z"],
    ["In 3 hours", "13:00", "2026-12-30T21:00:30.000Z"],
    ["This evening", "18:00", "2026-12-31T02:00:00.000Z"],
    ["Tomorrow", "Thu 9:00", "2026-12-31T17:00:00.000Z"],
    ["Next week", "Mon 9:00", "2027-01-04T17:00:00.000Z"],
  ]);
  expect(
    rows(load(false), "2026-12-31T02:30:00.000Z").map(([title, when]) => [title, when]),
  ).toEqual([
    ["In 1 hour", "7:30 PM"],
    ["In 3 hours", "9:30 PM"],
    ["Tomorrow", "Thu 9:00 AM"],
    ["Next week", "Mon 9:00 AM"],
  ]);
});

it("names a chosen option by the day it falls on and shows two that meet once", () => {
  inZone("UTC");
  const sunday = "2027-01-03T10:00:00.000Z";
  expect(
    rows(load(true), sunday, [
      { kind: "at", day: "sunday", time: "10:00" },
      { kind: "at", day: "monday", time: "09:00" },
      { kind: "at", day: "tomorrow", time: "09:00" },
      { kind: "at", day: "today", time: "12:00" },
      { kind: "at", day: "friday", time: "09:05" },
      { kind: "after", minutes: 90 },
      { kind: "after", minutes: 43200 },
    ]).map(([title, when]) => [title, when]),
  ).toEqual([
    ["In 90 minutes", "11:30"],
    ["This afternoon", "12:00"],
    ["Tomorrow", "Mon 9:00"],
    ["Friday", "Fri 9:05"],
    ["Next Sunday", "Sun 10:00"],
    ["In 30 days", "Feb 2, 10:00"],
  ]);
});

it("counts a duration from the press and keeps the day a menu showed past midnight", () => {
  inZone("UTC");
  const times = load(true);
  const [hour, , , tomorrow] = times.snoozeTimes(Date.parse("2026-12-30T16:30:00.000Z"));
  const pressed = Date.parse("2026-12-31T00:10:00.000Z");
  expect(times.snoozeUntil(hour!, pressed).toISOString()).toBe("2026-12-31T01:10:00.000Z");
  expect(times.snoozeUntil(tomorrow!, pressed).toISOString()).toBe("2026-12-31T09:00:00.000Z");
});

it("refuses a time clocks skip and takes the repeat of one once the first has passed", () => {
  const times = load(true);
  const at = (date: Day, minutes: number, now: string) => {
    const moment = times.momentAt(date, minutes, Date.parse(now));
    return moment === null ? null : new Date(moment).toISOString();
  };
  inZone("America/New_York");
  const spring = { year: 2027, month: 2, day: 14 };
  const autumn = { year: 2027, month: 10, day: 7 };
  expect(at(spring, 150, "2027-03-13T12:00:00.000Z")).toBeNull();
  expect(at(spring, 180, "2027-03-13T12:00:00.000Z")).toBe("2027-03-14T07:00:00.000Z");
  expect(at(autumn, 90, "2027-11-07T04:00:00.000Z")).toBe("2027-11-07T05:30:00.000Z");
  expect(at(autumn, 90, "2027-11-07T05:45:00.000Z")).toBe("2027-11-07T06:30:00.000Z");
  expect(
    times
      .snoozeTimes(Date.parse("2027-03-13T12:00:00.000Z"), [
        { kind: "at", day: "tomorrow", time: "02:30" },
      ])
      .map(({ until }) => until.toISOString()),
  ).toEqual(["2027-03-14T07:30:00.000Z"]);
  inZone("Europe/Berlin");
  const berlin = { year: 2027, month: 9, day: 31 };
  expect(at(berlin, 150, "2027-10-30T12:00:00.000Z")).toBe("2027-10-31T00:30:00.000Z");
  expect(at(berlin, 150, "2027-10-31T00:45:00.000Z")).toBe("2027-10-31T01:30:00.000Z");
});

it("reads a time as people type it and asks for the half of the day it can't tell", () => {
  const twelve = load(false);
  const minutes = (text: string) => twelve.readClock(text).minutes;
  expect(
    ["4:09 PM", "4:09pm", "4 p.m.", "12am", "12:30 PM", "16:09", "0:15", "1630"].map(minutes),
  ).toEqual([969, 969, 960, 0, 750, 969, 15, 990]);
  expect(twelve.readClock("4:09").error).toBe("Add AM or PM to the time.");
  expect(["", "25:00", "13 PM", "4:75 PM", "noon"].map(minutes)).toEqual(Array(5).fill(undefined));
  expect(load(true).readClock("9:05").minutes).toBe(545);
});
