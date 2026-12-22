import {
  type Appearance,
  ResolvedTheme,
  type Theme,
  ThemeToken,
  themeFallbacks,
} from "@unblock/contracts/theme";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ExtensionPoint from "./extension-point.ts";

/** A theme is data only, so it has no implementation. */
export const point = ExtensionPoint.make<Theme, undefined>("theme");

export const provide = (theme: Theme) =>
  ExtensionPoint.contribute(point, { descriptor: theme, implementation: undefined });

export const all = ExtensionPoint.descriptors(point);

/** Every theme, now and after each one is added, replaced or removed. */
export const changes = Stream.mapEffect(ExtensionPoint.watch(point), () => all);

const lookup = (theme: Theme, appearance: Appearance, token: ThemeToken): string | undefined => {
  const variant = appearance === "dark" ? (theme.dark ?? theme.light) : (theme.light ?? theme.dark);
  const fallback = themeFallbacks[token];
  return (
    variant?.colors[token] ??
    (fallback === undefined ? undefined : lookup(theme, appearance, fallback))
  );
};

const decodeResolved = Schema.decodeUnknownResult(ResolvedTheme);

/**
 * A value for every token, font and radius of `theme` in `appearance`. A color is the theme's
 * own, else its fallback token's, else `defaultTheme`'s by the same steps; a font or a radius
 * is the theme's, else `defaultTheme`'s. Fails when neither gives one a value.
 */
export const resolve = (theme: Theme, appearance: Appearance, defaultTheme: Theme) =>
  decodeResolved({
    id: theme.id,
    appearance,
    colors: Object.fromEntries(
      ThemeToken.literals.map((token) => [
        token,
        lookup(theme, appearance, token) ?? lookup(defaultTheme, appearance, token),
      ]),
    ),
    fonts: { ...defaultTheme.fonts, ...theme.fonts },
    radius: { ...defaultTheme.radius, ...theme.radius },
  });
