// The color token names and their meanings come from opencode-rune's view contract 1.19,
// crates/opencode-plugin-spec/src/generated/tokens.rs, under the MIT License:
// Copyright (c) 2026 Anomaly. `surface-floating`, `surface-inverse-hover`, `text-on-inverse`,
// `switch-knob` and `scrim` are Unblock's.

import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

export const ThemeId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+$/)),
  Schema.brand("ThemeId"),
);
export type ThemeId = typeof ThemeId.Type;

const Color = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/)),
);

const color = Schema.optionalKey(Color);

/** Every color a view may use, each optional. Views name these tokens and never a raw color. */
export const ThemeColors = Schema.Struct({
  /** The window's base background. */
  "bg-base": color,
  /** A background one step quieter than `bg-base`, such as a sidebar. */
  "bg-weak": color,
  /** A background one step stronger than `bg-base`, such as a title bar. */
  "bg-strong": color,
  /** The first raised layer: cards and grouped lists. */
  "surface-1": color,
  /** The second raised layer: controls on a card. */
  "surface-2": color,
  /** The third raised layer: a control's track, such as an off switch. */
  "surface-3": color,
  /** The fourth raised layer: the strongest fill a control uses. */
  "surface-4": color,
  /** The fill of a row or button under the pointer. */
  "surface-hover": color,
  /** The fill of a row or button while it is pressed. */
  "surface-press": color,
  /** The fill of a selected row or tab. */
  "surface-selected": color,
  /** A high-contrast inverse fill, such as the primary button's. */
  "surface-inverse": color,
  /** A `surface-inverse` fill under the pointer. */
  "surface-inverse-hover": color,
  /** The fill of a menu, a popover or a hover card. */
  "surface-floating": color,
  /** Headings and the most important text. */
  "text-strong": color,
  /** Body text. */
  "text-base": color,
  /** Secondary text: descriptions and labels. */
  "text-weak": color,
  /** Tertiary text: hints, placeholders and timestamps. */
  "text-weaker": color,
  /** Text in the app's chrome at full strength: menu and popover rows, header titles, list items. */
  "text-chrome": color,
  /** Secondary text in the app's chrome: header figures' labels, menu row names, tab titles. */
  "text-muted": color,
  /** Quiet figures and hints in the app's chrome, such as a header's counts. */
  "text-faint": color,
  /** Text on an `accent` fill. */
  "text-on-accent": color,
  /** Text on a `surface-inverse` fill, such as the primary button's label. */
  "text-on-inverse": color,
  /** Links and other interactive text. */
  "text-interactive": color,
  /** A machine's name in a message, told apart from the links around it. Unblock's. */
  "text-machine": color,
  /** An icon that needs emphasis. */
  "icon-strong": color,
  /** The default icon color. */
  "icon-base": color,
  /** A secondary icon. */
  "icon-weak": color,
  /** A decorative or disabled icon. */
  "icon-weaker": color,
  /** An icon on an `accent` fill. */
  "icon-on-accent": color,
  /** A strong border, such as a focused field's outline. */
  "border-strong": color,
  /** The default border. */
  "border-base": color,
  /** A hairline divider or a card's border. */
  "border-weak": color,
  /** The keyboard focus ring. */
  "border-focus": color,
  /** The brand accent: primary buttons and switches that are on. */
  accent: color,
  /** The knob of a switch that is on, over `accent`. One that is off is `surface-4`. Unblock's. */
  "switch-knob": color,
  /** An `accent` fill under the pointer. */
  "accent-hover": color,
  /** A quiet accent tint, such as a selected chip's fill. */
  "accent-subtle": color,
  /** Done or passing. */
  "status-success": color,
  /** Needs attention. */
  "status-warning": color,
  /** Failed, blocked or destructive. */
  "status-danger": color,
  /** Neutral information. */
  "status-info": color,
  /** A tinted background for success callouts and banners. */
  "status-success-bg": color,
  /** A tinted background for warning callouts and banners. */
  "status-warning-bg": color,
  /** A tinted background for danger callouts and banners. */
  "status-danger-bg": color,
  /** A tinted background for informational callouts and banners. */
  "status-info-bg": color,
  /** High-contrast danger ink for text and indicators on light or tinted danger surfaces. */
  "status-danger-strong": color,
  /** A letter tile's fill: the first of eight a name hashes to. */
  "avatar-orange": color,
  /** A letter tile's fill, the second of eight. */
  "avatar-yellow": color,
  /** A letter tile's fill, the third of eight. */
  "avatar-cyan": color,
  /** A letter tile's fill, the fourth of eight. */
  "avatar-green": color,
  /** A letter tile's fill, the fifth of eight. */
  "avatar-red": color,
  /** A letter tile's fill, the sixth of eight. */
  "avatar-pink": color,
  /** A letter tile's fill, the seventh of eight. */
  "avatar-blue": color,
  /** A letter tile's fill, the eighth of eight. */
  "avatar-purple": color,
  /** A gray letter tile's fill. Unblock's: a project's icon may be gray. */
  "avatar-gray": color,
  /** The letter on a tile. */
  "avatar-text": color,
  /** The hairline inside a tile's edge. */
  "avatar-ring": color,
  /** The light at the top of a colored tile, painted over its color. Unblock's. */
  "avatar-sheen": color,
  /** The shade at the bottom of a colored tile, painted over its color. Unblock's. */
  "avatar-shade": color,
  /** The first group of a chart, which tells groups apart by color. Unblock's, as the next two. */
  "chart-blue": color,
  /** The second group of a chart. */
  "chart-orange": color,
  /** The third group of a chart. */
  "chart-teal": color,
  /** Markdown heading text color. */
  "markdown-heading": color,
  /** Markdown bold/strong text color. */
  "markdown-strong": color,
  /** Markdown italic/emphasis text color. */
  "markdown-emph": color,
  /** Markdown blockquote text color. */
  "markdown-quote": color,
  /** Markdown inline code text color. */
  "markdown-code": color,
  /** Behind a dialog. */
  scrim: color,
});
export type ThemeColors = typeof ThemeColors.Type;

export const ThemeToken = Schema.Literals(Struct.keys(ThemeColors.fields));
export type ThemeToken = typeof ThemeToken.Type;

/** Which token a missing token takes its value from, before the default theme's. */
export const themeFallbacks: Partial<Record<ThemeToken, ThemeToken>> = {
  "bg-strong": "surface-2",
  "surface-selected": "surface-press",
  "text-base": "text-strong",
  "text-chrome": "text-strong",
  "text-muted": "text-weak",
  "text-faint": "text-weaker",
  "text-machine": "markdown-code",
  "icon-strong": "text-strong",
  "icon-base": "text-weak",
  "icon-weak": "text-weaker",
  "icon-on-accent": "text-on-accent",
  "surface-inverse-hover": "surface-inverse",
  "accent-hover": "accent",
  "accent-subtle": "surface-selected",
  "status-danger-strong": "status-danger",
  "avatar-ring": "border-base",
  "markdown-heading": "text-strong",
  "markdown-strong": "text-strong",
  "markdown-emph": "text-base",
  "markdown-quote": "text-weak",
  "markdown-code": "text-interactive",
};

export const Appearance = Schema.Literals(["dark", "light"]);
export type Appearance = typeof Appearance.Type;

export const ThemeVariant = Schema.Struct({ colors: ThemeColors });
export type ThemeVariant = typeof ThemeVariant.Type;

const radius = Schema.optionalKey(Schema.Number);

/** A theme as an extension contributes it: any token may be left out, and at least one variant is given. */
export const Theme = Schema.Struct({
  id: ThemeId,
  name: Schema.String,
  dark: Schema.optionalKey(ThemeVariant),
  light: Schema.optionalKey(ThemeVariant),
  fonts: Schema.optionalKey(
    Schema.Struct({
      sans: Schema.optionalKey(Schema.String),
      mono: Schema.optionalKey(Schema.String),
    }),
  ),
  radius: Schema.optionalKey(
    Schema.Struct({ xs: radius, sm: radius, md: radius, lg: radius, xl: radius, panel: radius }),
  ),
}).pipe(
  Schema.check(
    Schema.makeFilter((theme) => theme.dark !== undefined || theme.light !== undefined, {
      expected: "a theme with a dark variant, a light variant or both",
    }),
  ),
);
export type Theme = typeof Theme.Type;

/** What a client draws with: a value for every token. */
export const ResolvedTheme = Schema.Struct({
  id: ThemeId,
  appearance: Appearance,
  colors: Schema.Record(ThemeToken, Color),
  fonts: Schema.Struct({ sans: Schema.String, mono: Schema.String }),
  radius: Schema.Struct({
    xs: Schema.Number,
    sm: Schema.Number,
    md: Schema.Number,
    lg: Schema.Number,
    xl: Schema.Number,
    panel: Schema.Number,
  }),
});
export type ResolvedTheme = typeof ResolvedTheme.Type;

/** How far a node stands above what it sits on. The app owns each level's shadows. */
export const Elevation = Schema.Literals(["raised", "floating", "overlay"]);
export type Elevation = typeof Elevation.Type;
