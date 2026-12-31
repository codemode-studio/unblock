const ui = require("./view");
const time = require("./time");

const settingId = "threads.snoozePresets";
const longest = 30 * 1440;
const days = ["today", "tomorrow"].concat(
  [1, 2, 3, 4, 5, 6, 0].map((day) => time.dayNames[day].toLowerCase()),
);
const suggested = [
  ...time.snoozeDefaults,
  { kind: "after", minutes: 30 },
  { kind: "at", day: "saturday", time: "09:00" },
  { kind: "after", minutes: 1440 },
];
const whenW = 128;
const detailW = 222;
const amountW = 118;
const gap = ui.toolbarLayout.groupGap;
const settleMs = 600;

const same = (a, b) =>
  a.kind === b.kind && a.minutes === b.minutes && a.day === b.day && a.time === b.time;
const capitalized = (word) => word[0].toUpperCase() + word.slice(1);
const pad = (part) => String(part).padStart(2, "0");

/** Puts an option in a row, and what its field says. */
function write(row, option, unit = option.minutes && time.snoozeUnit(option.minutes)) {
  row.option = option;
  row.error = null;
  row.version++;
  if (option.kind === "after") {
    row.unit = unit;
    row.text = String(option.minutes / unit.minutes);
  } else row.text = time.clockAt(time.clockMinutes(option.time));
  return row;
}

function readField({ option, text, unit }) {
  if (option.kind === "at") {
    const { minutes, error } = time.readClock(text);
    if (error) return { error };
    return {
      option: { ...option, time: pad(Math.floor(minutes / 60)) + ":" + pad(minutes % 60) },
    };
  }
  const count = Number(text.trim() || NaN);
  const most = longest / unit.minutes;
  return Number.isInteger(count) && count >= 1 && count <= most
    ? { option: { kind: "after", minutes: count * unit.minutes } }
    : { error: "Enter 1 to " + String(most).replace(/(\d)(\d{3})$/, "$1,$2") + "." };
}

/** The snooze menus' times in Settings, one row each. A change saves on its own. */
module.exports = function snoozeOptions(host) {
  let rows = null;
  let added = null;
  let changed = false;
  let latest = null;
  let serial = 0;

  function rowOf(option) {
    const row = { id: ++serial, option, version: 0, error: null, timer: null };
    return write(row, option);
  }

  function forget() {
    for (const row of rows ?? []) clearTimeout(row.timer);
    rows = latest = added = null;
    changed = false;
  }

  function save() {
    if (!changed || !latest || latest.disabled || host.writing()) return;
    changed = false;
    host.writeSetting(
      latest.setting,
      rows.map(({ option }) => option),
      true,
    );
  }

  function settleAll() {
    for (const row of rows ?? []) if (row.timer) settle(row);
  }

  function edit(change) {
    if (!latest || latest.disabled) return;
    host.closeSelect();
    settleAll();
    change();
    changed = true;
    save();
  }

  /** Reads what was typed into a row's field. */
  function settle(row) {
    clearTimeout(row.timer);
    row.timer = null;
    const read = readField(row);
    row.error = read.error ?? null;
    if (read.error || same(read.option, row.option)) return;
    row.option = read.option;
    changed = true;
  }

  function type(row, text) {
    if (!latest || latest.disabled) return;
    row.text = text;
    row.error = null;
    clearTimeout(row.timer);
    row.timer = setTimeout(() => settle(row), settleMs);
  }

  function follow(value) {
    const waiting = changed || host.writing() || rows?.some(({ timer }) => timer);
    if (rows && (waiting || sameList(value))) return;
    for (const row of rows ?? []) clearTimeout(row.timer);
    rows = value.map(rowOf);
  }

  const sameList = (value) =>
    value.length === rows.length &&
    value.every((option, index) => same(option, rows[index].option));

  function amount(row) {
    const { unit, id } = row;
    const most = longest / unit.minutes;
    const count = () => row.option.minutes / unit.minutes;
    return ui.row({ w: detailW, gap, shrink: false }, [
      ui.stepper({
        key: "snooze-option-" + id + "-amount",
        name: "Amount",
        w: amountW,
        initial: row.text,
        value: row.text,
        valueVersion: row.version,
        invalid: !!row.error,
        disabled: latest.disabled,
        less: count() > 1,
        more: count() < most,
        onChange: ({ text }) => type(row, text),
        onStep: (by) =>
          edit(() => {
            const next = Math.min(most, Math.max(1, count() + by));
            write(row, { kind: "after", minutes: next * unit.minutes }, unit);
          }),
      }),
      picker(row, "unit", "Unit", detailW - amountW - gap, unit.id, time.snoozeUnits, (_, picked) =>
        edit(() => {
          const minutes = Math.min(longest, count() * picked.minutes);
          write(row, { kind: "after", minutes }, picked);
        }),
      ),
    ]);
  }

  function picker(row, field, title, width, value, options, onSelect) {
    const key = "snooze-option-" + row.id + "-" + field;
    return ui.col({ w: width, shrink: false }, [
      ui.select({
        key,
        title,
        fill: true,
        width,
        disabled: latest.disabled,
        open: host.isOpenSelect(key),
        value,
        options,
        onOpen: () => host.openSelect(key),
        onDismiss: () => host.closeSelect(),
        onSelect,
      }),
    ]);
  }

  function optionRow(row, now) {
    const { option, id } = row;
    const title = time.snoozeTitle(option, now);
    return ui.col({ key: "snooze-option-" + id, w: "full", shrink: false, exit: "none" }, [
      ui.row({ w: "full", h: 40, align: "center", gap, shrink: false }, [
        ui.label(title, "setting", { grow: 1, minW: 0, truncate: true }),
        picker(
          row,
          "when",
          "When",
          whenW,
          option.kind === "after" ? "after" : option.day,
          [
            { value: "after", title: "After" },
            ...days.map((day) => ({ value: day, title: capitalized(day) })),
          ],
          (when) =>
            edit(() => {
              const { minutes = 60, time: at = when === "today" ? "18:00" : "09:00" } = row.option;
              write(
                row,
                when === "after" ? { kind: "after", minutes } : { kind: "at", day: when, time: at },
              );
            }),
        ),
        option.kind === "after"
          ? amount(row)
          : ui.input({
              id: "snooze-option-" + id + "-time",
              name: "Time",
              w: detailW,
              transient: true,
              initial: row.text,
              value: row.text,
              valueVersion: row.version,
              invalid: !!row.error,
              onChange: ({ text }) => type(row, text),
            }),
        ui.iconButton({
          key: "snooze-option-" + id + "-remove",
          title: "Remove " + title,
          symbol: "close",
          size: 32,
          color: latest.disabled ? "icon-weaker" : "icon-weak",
          onPress: latest.disabled
            ? undefined
            : () =>
                edit(() => {
                  rows = rows.filter((each) => each !== row);
                }),
        }),
      ]),
      row.error &&
        ui.row({ w: "full", justify: "end", pb: 6, shrink: false }, [
          ui.col({ w: detailW + 32 + gap }, [
            ui.fieldError("snooze-option-" + id + "-error", row.error),
          ]),
        ]),
    ]);
  }

  return {
    onShow(state) {
      const setting = state.byId.get(settingId);
      if (!setting) return;
      latest = { setting, disabled: state.disabled };
      if (rows) save();
      follow(setting.value);
    },
    onScopeChange: forget,
    onTargetChange: forget,
    disconnect: forget,
    onHide() {
      settleAll();
      save();
      forget();
    },
    render(state) {
      const setting = state.byId.get(settingId);
      if (!setting || !rows) return null;
      const next = suggested.find((option) => !rows.some((row) => same(row.option, option)));
      const now = Date.now();
      return ui.col({ key: "snooze-options", w: "full", pb: 4, shrink: false }, [
        host.shared.settingRow({
          setting,
          title: setting.ui.label,
          disabled: state.disabled,
          rightControl: ui.button({
            key: "snooze-options-add",
            title: "Add option",
            symbol: "plus",
            showTitle: true,
            disabled: state.disabled || rows.length >= time.maxSnoozeOptions,
            onPress: () =>
              edit(() => {
                added = rowOf(next);
                rows.push(added);
              }),
          }),
        }),
        ...rows.map((row) =>
          row === added
            ? ui.reveal({ target: "snooze-option-" + row.id }, [optionRow(row, now)])
            : optionRow(row, now),
        ),
      ]);
    },
  };
};
