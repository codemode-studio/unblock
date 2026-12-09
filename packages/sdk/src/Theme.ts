import type { Theme } from "@ade/contracts/theme";

import * as ExtensionPoint from "./ExtensionPoint.ts";

/** A theme is data only, so it has no implementation. */
export const point = ExtensionPoint.make<Theme, undefined>("theme");

export const provide = (theme: Theme) =>
  ExtensionPoint.contribute(point, { descriptor: theme, implementation: undefined });

export const all = ExtensionPoint.contributions(point);
