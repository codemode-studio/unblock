const region = require("@unblock/region");

const minuteMs = 60000;
const dayMs = 1440 * minuteMs;
const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const monthNames = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const weekdays = dayNames.map((name) => name.slice(0, 3));
const maxSnoozeOptions = 8;
const snoozeDefaults = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];

/** Minutes past midnight, the way the person's region writes the time of day. */
function clockAt(minutes) {
  const hour = Math.floor(minutes / 60);
  const past = ":" + String(minutes % 60).padStart(2, "0");
  return region().hour24 ? hour + past : (hour % 12 || 12) + past + (hour < 12 ? " AM" : " PM");
}

function clock(date) {
  return clockAt(date.getHours() * 60 + date.getMinutes());
}

/** Reads a typed time of day as minutes past midnight, or says what is wrong with it. */
function readClock(text) {
  const match = /^(\d{1,2})(?:[:.h ]?(\d{2}))?\s*(?:([ap])\.?\s*(?:m\.?)?)?$/i.exec(text.trim());
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2] ?? 0);
  const half = match?.[3]?.toLowerCase();
  if (!match || minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23))
    return {
      error: region().hour24 ? "Enter a time such as 18:30." : "Enter a time such as 6:30 PM.",
    };
  if (half) return { minutes: ((hour % 12) + (half === "p" ? 12 : 0)) * 60 + minute };
  if (!region().hour24 && hour >= 1 && hour <= 12) return { error: "Add AM or PM to the time." };
  return { minutes: hour * 60 + minute };
}

function dateOf(time) {
  const date = new Date(time);
  return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate() };
}

function movedDate({ year, month, day }, days, months = 0) {
  const last = new Date(Date.UTC(year, month + months + 1, 0)).getUTCDate();
  const date = new Date(Date.UTC(year, month + months, months ? Math.min(day, last) : day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth(), day: date.getUTCDate() };
}

const dateNumber = ({ year, month, day }) => Math.round(Date.UTC(year, month, day) / dayMs);
const weekdayOf = (date) => (dateNumber(date) + 4) % 7;

function dateLabel({ year, month, day }, now) {
  const past = year === new Date(now).getFullYear() ? "" : ", " + year;
  return monthNames[month].slice(0, 3) + " " + day + past;
}

const offsetAt = (time) => new Date(time).getTimezoneOffset() * minuteMs;

/**
 * Every moment a local date and time names: two where clocks go back, none where they skip it.
 * Date resolves both by picking one, and which one depends on the engine.
 */
function moments(date, minutes) {
  const wall = Date.UTC(date.year, date.month, date.day, 0, minutes);
  const offsets = new Set([offsetAt(wall - dayMs), offsetAt(wall + dayMs)]);
  return [...offsets]
    .map((offset) => wall + offset)
    .filter((time) => time - offsetAt(time) === wall)
    .toSorted((a, b) => a - b);
}

/** The next moment a local date and time names, or the last one when all have passed. */
function momentAt(date, minutes, now) {
  const all = moments(date, minutes);
  return all.find((time) => time > now) ?? all.at(-1) ?? null;
}

/** The same, moved past the hour clocks skip. */
function wakeAt(date, minutes, now) {
  const wall = Date.UTC(date.year, date.month, date.day, 0, minutes);
  return momentAt(date, minutes, now) ?? wall + offsetAt(wall - dayMs);
}

const snoozeUnits = [
  { id: "m", minutes: 1, one: "minute", title: "Minutes" },
  { id: "h", minutes: 60, one: "hour", title: "Hours" },
  { id: "d", minutes: 1440, one: "day", title: "Days" },
];

/** The largest unit that divides a duration evenly. */
function snoozeUnit(minutes) {
  return snoozeUnits.findLast((unit) => minutes % unit.minutes === 0);
}

const clockMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

const daysAhead = (day, today) =>
  day === "today"
    ? 0
    : day === "tomorrow"
      ? 1
      : (dayNames.findIndex((name) => name.toLowerCase() === day) - weekdayOf(today) + 7) % 7 || 7;

function snoozeTitle(option, now) {
  if (option.kind === "after") {
    const unit = snoozeUnit(option.minutes);
    const count = option.minutes / unit.minutes;
    return "In " + count + " " + unit.one + (count === 1 ? "" : "s");
  }
  const { day } = option;
  const ahead = daysAhead(day, dateOf(now));
  if (ahead === 0) {
    const minutes = clockMinutes(option.time);
    return "This " + (minutes < 720 ? "morning" : minutes < 1020 ? "afternoon" : "evening");
  }
  if (ahead === 1) return "Tomorrow";
  if (day === "monday") return "Next week";
  return (ahead === 7 ? "Next " : "") + day[0].toUpperCase() + day.slice(1);
}

function snoozeTime(option, now) {
  const title = snoozeTitle(option, now);
  if (option.kind === "after") {
    const unit = snoozeUnit(option.minutes);
    return {
      id: option.minutes / unit.minutes + unit.id,
      title,
      until: now + option.minutes * minuteMs,
    };
  }
  const today = dateOf(now);
  return {
    id: option.day + "-" + option.time,
    title,
    until: wakeAt(movedDate(today, daysAhead(option.day, today)), clockMinutes(option.time), now),
  };
}

/** What a snooze menu offers now, soonest first, one row for each minute it would wake at. */
function snoozeTimes(now, options = snoozeDefaults) {
  const today = dateNumber(dateOf(now));
  const taken = new Set();
  return options
    .map((option) => ({ ...snoozeTime(option, now), option }))
    .filter(({ until }) => until > now)
    .toSorted((a, b) => Math.floor(a.until / minuteMs) - Math.floor(b.until / minuteMs))
    .filter(({ until }) => {
      const minute = Math.floor(until / minuteMs);
      return !taken.has(minute) && taken.add(minute);
    })
    .map((entry) => {
      const until = new Date(entry.until);
      const date = dateOf(entry.until);
      const ahead = dateNumber(date) - today;
      const day =
        ahead === 0
          ? ""
          : (ahead > 7 ? dateLabel(date, now) + "," : weekdays[until.getDay()]) + " ";
      return { ...entry, until, when: day + clock(until) };
    });
}

/** When a menu row wakes: a duration counts from the press, however long the menu was open. */
function snoozeUntil({ option, until }, now) {
  return option.kind === "after" ? new Date(now + option.minutes * minuteMs) : until;
}

function ago(time) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

/** How long `thread` has worked, waited or been settled, or how long ago it changed. */
function threadAge(thread, now) {
  const since =
    (thread.working && thread.workingSince) ||
    thread.waitingSince ||
    (thread.section === "settled" && thread.settledAt) ||
    thread.updatedAt;
  const ms = Date.parse(since);
  if (!Number.isFinite(ms) || !Number.isFinite(now)) return null;
  const minutes = Math.max(0, Math.floor((now - ms) / 60000));
  if (minutes >= 1440) return Math.floor(minutes / 1440) + "d";
  if (minutes >= 60)
    return Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
  return minutes + "m";
}

function seconds(from, to) {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
}

function duration(total) {
  if (total < 60) return total + "s";
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return minutes + "m " + (total % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

module.exports = {
  ago,
  clock,
  clockAt,
  clockMinutes,
  dateLabel,
  dateNumber,
  dateOf,
  dayNames,
  duration,
  maxSnoozeOptions,
  momentAt,
  monthNames,
  movedDate,
  readClock,
  region,
  seconds,
  snoozeDefaults,
  snoozeTimes,
  snoozeTitle,
  snoozeUnit,
  snoozeUnits,
  snoozeUntil,
  threadAge,
  weekdayOf,
};
