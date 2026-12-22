import type { Theme as ThemeSchema } from "@unblock/contracts/theme";
import { Theme } from "@unblock/sdk";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { ratio } from "../src/contrast.ts";
import { dark } from "../src/dark.ts";
import * as palettes from "../src/palettes.ts";

const themes = Object.values(palettes).filter(
  (value): value is ThemeSchema => typeof value === "object" && "id" in value,
);

describe("a built-in theme", () => {
  it.each(
    themes.flatMap((theme) =>
      (["light", "dark"] as const).map((appearance) => [theme.name, appearance, theme] as const),
    ),
  )("shows a switch's knob on and off in %s %s", (_, appearance, theme) => {
    const { colors } = Result.getOrThrow(Theme.resolve(theme, appearance, dark));

    expect(ratio(colors["switch-knob"], "#FFFFFF"), "a light knob").toBeLessThan(1.1);
    expect(ratio(colors["switch-knob"], colors.accent)).toBeGreaterThan(1.75);
    expect(ratio(colors["surface-4"], colors["surface-3"])).toBeGreaterThan(2);
  });
});
