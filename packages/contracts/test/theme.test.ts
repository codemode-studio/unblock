import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { Theme } from "../src/theme.ts";

const decode = Schema.decodeUnknownResult(Theme);

describe("theme contract", () => {
  it("ignores a color it does not know, so a theme written for a newer Unblock still loads", () => {
    const decoded = decode({
      id: "space.later",
      name: "Later",
      dark: { colors: { "text-weak": "#999999", "text-sparkle": "#FF00FF" } },
    });
    expect(decoded).toMatchObject({
      _tag: "Success",
      success: { dark: { colors: { "text-weak": "#999999" } } },
    });
    expect(decoded._tag === "Success" && Object.keys(decoded.success.dark?.colors ?? {})).toEqual([
      "text-weak",
    ]);
  });

  it("refuses a theme with neither a dark nor a light variant", () => {
    expect(decode({ id: "space.empty", name: "Empty" })._tag).toBe("Failure");
    expect(decode({ id: "space.light", name: "Light", light: { colors: {} } })._tag).toBe(
      "Success",
    );
  });
});
