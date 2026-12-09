import * as Schema from "effect/Schema";

export const ThemeId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+$/)),
  Schema.brand("ThemeId"),
);
export type ThemeId = typeof ThemeId.Type;

const Color = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/)),
);

/** Every color a view may use. Views name these tokens and never a raw color. */
export const ThemeColors = Schema.Struct({
  bgDeep: Color,
  bgBase: Color,
  layer1: Color,
  layer2: Color,
  layer3: Color,
  text: Color,
  textMuted: Color,
  textFaint: Color,
  iconFaint: Color,
  borderMuted: Color,
  border: Color,
  borderStrong: Color,
  hover: Color,
  pressed: Color,
  accent: Color,
  accentSolid: Color,
  success: Color,
  warning: Color,
  danger: Color,
  info: Color,
});

export const Theme = Schema.Struct({
  id: ThemeId,
  name: Schema.String,
  appearance: Schema.Literals(["dark", "light"]),
  colors: ThemeColors,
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
export type Theme = typeof Theme.Type;
