import { Theme as ThemeSchema, ThemeToken } from "@unblock/contracts/theme";
import { Theme } from "@unblock/sdk";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { dark } from "../src/dark.ts";

const resolved = (theme: ThemeSchema, appearance: "dark" | "light") =>
  Result.getOrThrow(Theme.resolve(theme, appearance, dark));

describe("resolving a theme", () => {
  it("gives every token a value in the default theme, so a new token needs a default or a fallback", () => {
    for (const appearance of ["dark", "light"] as const) {
      const theme = resolved(dark, appearance);
      expect(theme.fonts).toEqual({ sans: "Geist", mono: "Geist Mono" });
      expect(Object.keys(theme.colors).toSorted()).toEqual(ThemeToken.literals.toSorted());
    }
  });

  it("takes a token's own value, then its fallback in the same theme, then the default theme's", () => {
    const partial = Schema.decodeUnknownSync(ThemeSchema)({
      id: "space.quiet",
      name: "Quiet",
      light: { colors: { "text-weak": "#123456", "icon-base": "#654321" } },
      fonts: { sans: "Inter" },
    });

    const results = (["dark", "light"] as const).map((appearance) => {
      const { colors, fonts, radius } = resolved(partial, appearance);
      return {
        appearance,
        own: colors["icon-base"],
        followsFallback: colors["text-muted"],
        fromDefault: colors["bg-base"],
        fallbackFromDefault: colors["text-base"],
        fonts,
        panel: radius.panel,
      };
    });

    expect(results).toEqual(
      (["dark", "light"] as const).map((appearance) => ({
        appearance,
        own: "#654321",
        followsFallback: "#123456",
        fromDefault: "#161616",
        fallbackFromDefault: "#FAFAFA",
        fonts: { sans: "Inter", mono: "Geist Mono" },
        panel: 12,
      })),
    );
  });
});
