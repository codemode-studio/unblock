import { Setting } from "@unblock/sdk";
import * as Schema from "effect/Schema";

export const MAX_SNOOZE_PRESETS = 8;
export const MAX_SNOOZE_PRESET_MINUTES = 30 * 24 * 60;

export const SnoozePreset = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("after"),
    minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SNOOZE_PRESET_MINUTES })),
  }),
  Schema.Struct({
    kind: Schema.Literal("at"),
    day: Schema.Literals([
      "today",
      "tomorrow",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ]),
    time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  }),
]);
export type SnoozePreset = typeof SnoozePreset.Type;

const defaults: ReadonlyArray<SnoozePreset> = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];

export const SnoozePresets = Setting.make("threads.snoozePresets", {
  title: "Snooze options",
  description:
    'Up to 8 times the snooze menus offer. {"kind":"after","minutes":60} counts from now. {"kind":"at","day":"tomorrow","time":"09:00"} wakes at a local time: today, tomorrow or the next monday to sunday.',
  sync: true,
  schema: Schema.Array(SnoozePreset).check(Schema.isMaxLength(MAX_SNOOZE_PRESETS)),
  default: defaults,
  ui: {
    page: "threads",
    scopes: ["user", "space"],
    hidden: true,
    labelKey: "setting.snoozePresets.label",
    emptyLabelKey: "setting.snoozePresets.empty",
    countKey: "setting.snoozePresets.count",
  },
});

export const SnoozeSection = {
  id: "threads.snoozePresets",
  page: "threads",
  titleKey: "section.lifecycle",
  sectionOrder: 30,
  order: 30,
  scopes: ["user", "space"],
  view: "threads.settings.snoozePresets",
  settings: ["threads.snoozePresets"],
  searchTerms: [
    {
      titleKey: "setting.snoozePresets.label",
      keywords: ["snooze", "presets", "later", "remind", "wake", "hide", "custom"],
    },
  ],
} satisfies Setting.SettingsSectionInput;
