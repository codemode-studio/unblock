import * as DateTime from "effect/DateTime";

export interface Cron {
  readonly minutes: ReadonlyArray<number>;
  readonly hours: ReadonlyArray<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly anyDay: boolean;
  readonly anyWeekday: boolean;
}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 7 },
] as const;

const DAY_MS = 86_400_000;
const YEARS_SEARCHED = 8;

const parseField = (
  text: string,
  field: (typeof FIELDS)[number],
): ReadonlyArray<number> | string => {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (match === null)
      return `Its ${field.name} field "${text}" is not a number, range, list or step.`;
    const step = match[4] === undefined ? 1 : Number(match[4]);
    const from = match[1] === "*" ? field.min : Number(match[2]);
    const to =
      match[1] === "*"
        ? field.max
        : match[3] === undefined
          ? match[4] === undefined
            ? from
            : field.max
          : Number(match[3]);
    if (step < 1 || from < field.min || to > field.max || from > to) {
      return `Its ${field.name} field "${text}" goes outside ${field.min}-${field.max}.`;
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].toSorted((a, b) => a - b);
};

/** Five fields, minute hour day month weekday, each a number, range, list or step; 0 and 7 are Sunday. */
export const parse = (expression: string): Cron | string => {
  const texts = expression.trim().split(/\s+/);
  if (texts.length !== 5)
    return "A cron expression has five fields: minute hour day month weekday.";
  const parsed: Array<ReadonlyArray<number>> = [];
  for (const [index, field] of FIELDS.entries()) {
    const values = parseField(texts[index]!, field);
    if (typeof values === "string") return values;
    parsed.push(values);
  }
  const [minutes, hours, days, months, weekdays] = parsed as [
    ReadonlyArray<number>,
    ReadonlyArray<number>,
    ReadonlyArray<number>,
    ReadonlyArray<number>,
    ReadonlyArray<number>,
  ];
  return {
    minutes,
    hours,
    days: new Set(days),
    months: new Set(months),
    weekdays: new Set(weekdays.map((day) => day % 7)),
    anyDay: texts[2] === "*",
    anyWeekday: texts[4] === "*",
  };
};

/** Cron's rule: with both restricted, a day matches when either its day or its weekday does. */
const dayMatches = (cron: Cron, day: number, weekday: number) =>
  cron.anyDay || cron.anyWeekday
    ? cron.days.has(day) && cron.weekdays.has(weekday)
    : cron.days.has(day) || cron.weekdays.has(weekday);

/** The first time after `after` whose wall clock in `timeZone` matches, or null within eight years. */
export const nextAfter = (cron: Cron, timeZone: string, after: number): number | null => {
  const start = DateTime.toParts(DateTime.makeZonedUnsafe(after, { timeZone }));
  const firstDay = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset < 366 * YEARS_SEARCHED; offset++) {
    const date = new Date(firstDay + offset * DAY_MS);
    const month = date.getUTCMonth() + 1;
    if (!cron.months.has(month) || !dayMatches(cron, date.getUTCDate(), date.getUTCDay())) continue;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const candidate = DateTime.toEpochMillis(
          DateTime.makeZonedUnsafe(
            {
              year: date.getUTCFullYear(),
              month,
              day: date.getUTCDate(),
              hour,
              minute,
              second: 0,
              millisecond: 0,
            },
            { timeZone, adjustForTimeZone: true },
          ),
        );
        if (candidate > after) return candidate;
      }
    }
  }
  return null;
};
