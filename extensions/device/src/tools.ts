import * as Schema from "effect/Schema";

/** What a simulator's own Settings has for these, smallest first. */
export const TEXT_SIZES = [
  "extra-small",
  "small",
  "medium",
  "large",
  "extra-large",
  "extra-extra-large",
  "extra-extra-extra-large",
  "accessibility-medium",
  "accessibility-large",
  "accessibility-extra-large",
  "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

/** How a device is set up. One it has no such setting for is left out. */
export const Settings = Schema.Struct({
  appearance: Schema.optionalKey(Schema.Literals(["light", "dark"])),
  textSize: Schema.optionalKey(Schema.Literals(TEXT_SIZES)),
  liquidGlass: Schema.optionalKey(Schema.Literals(["clear", "tinted"])),
  colorFilter: Schema.optionalKey(
    Schema.Literals(["none", "grayscale", "red-green", "green-red", "blue-yellow"]),
  ),
  reduceMotion: Schema.optionalKey(Schema.Boolean),
  increaseContrast: Schema.optionalKey(Schema.Boolean),
  reduceTransparency: Schema.optionalKey(Schema.Boolean),
  showBorders: Schema.optionalKey(Schema.Boolean),
  voiceOver: Schema.optionalKey(Schema.Boolean),
});
export type Settings = typeof Settings.Type;

const App = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][\w-]*(\.[\w-]+)+$/),
  Schema.isMaxLength(256),
).annotate({ description: "Its bundle id or package, such as com.apple.Preferences." });

const Permission = Schema.Literals([
  "camera",
  "microphone",
  "notifications",
  "photos",
  "contacts",
  "calendar",
  "reminders",
  "location",
  "motion",
  "media-library",
  "siri",
]);
export type Permission = typeof Permission.Type;

export const Change = Schema.Union([
  Schema.Struct({ do: Schema.Literal("set"), settings: Settings }),
  Schema.Struct({
    do: Schema.Literal("locate"),
    /** Null stops pretending to be anywhere. */
    at: Schema.NullOr(
      Schema.Struct({
        latitude: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
        longitude: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
      }),
    ),
  }),
  Schema.Struct({
    do: Schema.Literal("permit"),
    app: App,
    permission: Permission,
    access: Schema.Literals(["grant", "revoke", "reset"]),
  }),
  Schema.Struct({
    do: Schema.Literal("notify"),
    app: App,
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024)),
  }),
]);
export type Change = typeof Change.Type;

/** A part of the screen, from 0 to 1 across the picture `device.screen` sends. */
export const Area = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});
export type Area = typeof Area.Type;

export interface Look {
  /** The app in front. */
  readonly app?: string;
  /** Where each element an agent would read is, when asked for. */
  readonly elements?: ReadonlyArray<Area>;
}

export const Frame = Schema.Struct({
  /** A PNG in base64 with a hole for the screen. */
  png: Schema.String,
  /** All of these are in the same unit. */
  width: Schema.Finite,
  height: Schema.Finite,
  screen: Schema.Struct({ ...Area.fields, radius: Schema.Finite }),
});
export type Frame = typeof Frame.Type;

/** What a device can do beyond its screen, for whoever builds on it. */
export interface Tools {
  readonly look: (serial: string, elements: boolean) => Promise<Look>;
  readonly settings: (serial: string) => Promise<Settings>;
  readonly change: (serial: string, change: Change) => Promise<void>;
  /** What the event log says of changed settings, for a system with its own names for them. */
  readonly note?: (settings: Settings) => string;
}
