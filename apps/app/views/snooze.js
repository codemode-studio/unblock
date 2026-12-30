const ui = require("./view");
const time = require("./time");

const minuteMs = 60000;
const longest = 9999 * 1440;
const columnW = 184;
const columnGap = 12;
let asked = null;
let midnight = null;

/** A menu's snooze times, with Custom after them. */
function snoozeItems(key, { now, options, disabled, height, snooze, custom }) {
  return [
    ...time.snoozeTimes(now(), options).map((entry) =>
      ui.menuItem({
        key: key + entry.id,
        title: entry.title,
        trailing: [ui.label(entry.when, "meta")],
        disabled,
        height,
        onPress: () => snooze(time.snoozeUntil(entry, now()).toISOString()),
      }),
    ),
    ui.menuItem({ key: key + "custom", title: "Custom", disabled, height, onPress: custom }),
  ];
}

/** Asks for an exact time or a duration, then hands `snooze` when to wake. */
function ask({ now = Date.now, focusReturn, snooze }) {
  const soon = now() + 60 * minuteMs;
  asked = {
    now,
    focusReturn,
    snooze,
    mode: "at",
    date: time.dateOf(soon),
    clock: time.clock(new Date(soon)),
    calendar: null,
    amount: "2",
    amountVersion: 0,
    unit: time.snoozeUnits[1],
    unitOpen: false,
    error: null,
  };
}

function close() {
  asked = null;
  clearTimeout(midnight?.timer);
  midnight = null;
}

function edit(fields) {
  Object.assign(asked, { error: null }, fields);
}

const amountOf = ({ amount }) => Number(amount.trim().replace(",", ".") || NaN);

function chosen(now) {
  if (asked.mode === "after") {
    const minutes = amountOf(asked) * asked.unit.minutes;
    return minutes >= 1 && minutes <= longest
      ? { until: now + Math.round(minutes) * minuteMs }
      : { error: "Enter a duration between 1 minute and 9,999 days." };
  }
  const { minutes, error } = time.readClock(asked.clock);
  if (error) return { error };
  const until = time.momentAt(asked.date, minutes, now);
  if (until === null)
    return { error: "Clocks skip " + time.clockAt(minutes) + " that day. Choose another time." };
  return until > now ? { until } : { error: "That time has passed. Choose a later one." };
}

/** Draws again when the day turns, so the calendar turns yesterday off. */
function followMidnight(now) {
  const today = time.dateNumber(time.dateOf(now));
  if (midnight?.today === today) return;
  clearTimeout(midnight?.timer);
  const next = time.momentAt(time.movedDate(time.dateOf(now), 1), 0, now) ?? now + 60 * minuteMs;
  midnight = { today, timer: setTimeout(() => (midnight = null), next - now + 1000) };
}

function dateField(now) {
  const today = time.dateOf(now);
  const key = "snooze-date";
  const { date, calendar } = asked;
  const opened = time.dateNumber(date) < time.dateNumber(today) ? today : date;
  const trigger = ui.selectTrigger({
    key,
    title: "Date",
    symbol: "calendar",
    fill: true,
    open: !!calendar,
    valueText: time.dayNames[time.weekdayOf(date)].slice(0, 3) + ", " + time.dateLabel(date, now),
    onPress: () => edit({ calendar: calendar ? null : { cursor: opened, focused: true } }),
  });
  if (!calendar) return trigger;
  return ui.row({ w: "full", shrink: false }, [
    trigger,
    ui.popover(
      {
        key: "snooze-calendar-popover",
        anchor: key,
        align: "start",
        label: "Date",
        focusReturn: key,
        onDismiss: () => edit({ calendar: null }),
      },
      [
        ui.calendar({
          key: "snooze-calendar",
          selected: date,
          today,
          min: today,
          ...calendar,
          onCursor: (cursor, focused) => edit({ calendar: { cursor, focused } }),
          onSelect: (picked) => edit({ date: picked, calendar: null }),
        }),
      ],
    ),
  ]);
}

function amountField(enter) {
  const { amount, amountVersion, unit } = asked;
  const count = amountOf(asked);
  const most = Math.floor(longest / unit.minutes);
  return ui.stepper({
    key: "snooze-amount",
    name: "Snooze for",
    initial: amount,
    value: amount,
    valueVersion: amountVersion,
    invalid: !!asked.error,
    less: !(count <= 1),
    more: !(count >= most),
    ...enter,
    onChange: ({ text }) => edit({ amount: text }),
    onStep(by) {
      const from = Number.isFinite(count) ? count : 0;
      const next = by > 0 ? Math.floor(from) + 1 : Math.ceil(from) - 1;
      edit({
        amount: String(Math.min(most, Math.max(1, next))),
        amountVersion: amountVersion + 1,
      });
    },
  });
}

const column = (title, field) =>
  ui.col({ w: columnW, shrink: false }, [ui.formRow({ title, vertical: true }, [field])]);

/** The open dialog, drawn once by the window whatever menu asked. */
function dialog({ connected = true, editOptions }) {
  if (!asked) return null;
  const now = asked.now();
  followMidnight(now);
  const { mode, error, unit } = asked;
  const submit = () => {
    if (!asked || !connected) return;
    const { until, error: problem } = chosen(asked.now());
    if (problem) return edit({ error: problem });
    const { snooze } = asked;
    close();
    snooze(new Date(until).toISOString());
  };
  const enter = { keepText: true, onSubmit: submit, onSubmitBlank: submit };
  return ui.dialog(
    {
      key: "custom-snooze",
      title: "Custom snooze",
      width: columnW * 2 + columnGap + 40,
      focusReturn: asked.focusReturn,
      onDismiss: close,
      footerLeft:
        editOptions &&
        ui.button({
          key: "custom-snooze-options",
          title: "Edit snooze options",
          symbol: "settings",
          showTitle: true,
          quiet: true,
          compact: true,
          tooltip: false,
          onPress() {
            close();
            editOptions();
          },
        }),
      submit: { title: "Snooze", disabled: !connected, onPress: submit },
    },
    [
      ui.row({ w: "full", shrink: false }, [
        ui.segments(
          [
            { key: "at", title: "Date and time" },
            { key: "after", title: "Duration" },
          ],
          mode,
          (next) => edit({ mode: next, calendar: null, unitOpen: false }),
          "snooze-mode",
        ),
      ]),
      ui.row(
        { key: "snooze-" + mode, w: "full", gap: columnGap, align: "start", shrink: false },
        mode === "at"
          ? [
              column("Date", dateField(now)),
              column(
                "Time",
                ui.input({
                  id: "snooze-time",
                  name: "Time",
                  symbol: "clock",
                  transient: true,
                  initial: asked.clock,
                  invalid: !!error,
                  ...enter,
                  onChange: ({ text }) => edit({ clock: text }),
                }),
              ),
            ]
          : [
              column("Snooze for", amountField(enter)),
              column(
                "Unit",
                ui.select({
                  key: "snooze-unit",
                  title: "Unit",
                  fill: true,
                  width: columnW,
                  open: asked.unitOpen,
                  value: unit.id,
                  options: time.snoozeUnits,
                  onOpen: () => (asked.unitOpen = true),
                  onDismiss: () => (asked.unitOpen = false),
                  onSelect: (_, picked) => edit({ unit: picked }),
                }),
              ),
            ],
      ),
      ui.fieldError("custom-snooze-error", error),
    ],
  );
}

module.exports = { ask, dialog, snoozeItems };
