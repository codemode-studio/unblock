import type { Appearance } from "@unblock/contracts/theme";
import { Theme } from "@unblock/sdk";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { mix, ratio } from "../src/contrast.ts";
import { dark } from "../src/dark.ts";
import * as Omarchy from "../src/omarchy.ts";

const catppuccinLatte: Omarchy.Colors = {
  mode: "light",
  background: "#eff1f5",
  dark_background: "#e3e4e8",
  foreground: "#4c4f69",
  accent: "#1e66f5",
  blue: "#1e66f5",
  magenta: "#ea76cb",
  green: "#40a02b",
  yellow: "#df8e1d",
  red: "#d20f39",
};

const rosePine: Omarchy.Colors = {
  mode: "light",
  background: "#faf4ed",
  dark_background: "#ede7e1",
  foreground: "#575279",
  accent: "#56949f",
  blue: "#56949f",
  magenta: "#907aa9",
  green: "#286983",
  yellow: "#ea9d34",
  red: "#b4637a",
};

const paleAccent: Omarchy.Colors = {
  mode: "dark",
  background: "#1c1c1e",
  dark_background: "#161618",
  foreground: "#e1ebf7",
  accent: "#e1ebf7",
  blue: "#93b6f2",
  magenta: "#cba6f7",
  green: "#cef058",
  yellow: "#ffd330",
  red: "#fa6d80",
};

const resolved = (colors: Omarchy.Colors, corners?: number, appearance: Appearance = colors.mode) =>
  Result.getOrThrow(
    Theme.resolve(Omarchy.themeOf({ colors, corners, font: undefined }), appearance, dark),
  );

const radius = (corners?: number) => resolved(paleAccent, corners).radius;

describe("the Omarchy theme", () => {
  it.each([
    ["a light theme with pale status colors", catppuccinLatte],
    ["a light theme with a pale accent", rosePine],
    ["a dark theme whose accent is its text color", paleAccent],
  ])("keeps small text readable on %s", (_, colors) => {
    const theme = resolved(colors).colors;
    const pairs = [
      ...(
        [
          "text-strong",
          "text-weak",
          "text-weaker",
          "text-interactive",
          "status-success",
          "status-warning",
          "status-danger",
          "markdown-code",
        ] as const
      ).flatMap((text) => [
        [text, "bg-base"] as const,
        [text, "bg-weak"] as const,
        [text, "surface-1"] as const,
      ]),
      ["text-on-accent", "accent"] as const,
      ["text-on-inverse", "surface-inverse"] as const,
    ];

    expect(
      pairs.filter(([text, surface]) => ratio(theme[text], theme[surface]) < 4.5),
      "text below 4.5:1",
    ).toEqual([]);
    expect(
      (["status-success", "status-warning", "status-danger"] as const).filter((status) => {
        const tint = theme[`${status}-bg`];
        const strength = Number.parseInt(tint.slice(7), 16) / 255;
        return ratio(theme[status], mix(theme["surface-1"], tint, strength)) < 4.5;
      }),
      "status text below 4.5:1 on its own tint",
    ).toEqual([]);
    expect([theme["bg-base"], theme["bg-weak"], theme.accent]).toEqual([
      colors.background,
      colors.dark_background,
      colors.accent,
    ]);
  });

  it("links in the accent, or in blue when the accent would pass for text", () => {
    const link = (accent: string) =>
      resolved({ ...paleAccent, accent }).colors["text-interactive"].toLowerCase();

    expect(link("#ff9f67")).toBe("#ff9f67");
    expect(link(paleAccent.foreground)).toBe(paleAccent.blue);
    expect(link("#dde8f5")).toBe(paleAccent.blue);
  });

  it("keeps a switch's knob white until the accent is too pale to show it", () => {
    const knob = (accent: string) => resolved({ ...paleAccent, accent }).colors["switch-knob"];

    expect(knob("#7aa2f7")).toBe("#FFFFFF");
    expect(knob(paleAccent.accent)).toBe(paleAccent.background);
    expect(knob("#cef058")).toBe(paleAccent.background);
  });

  it("draws the applied variant whatever the window's appearance is", () => {
    expect(resolved(paleAccent, 0, "light").colors).toEqual(resolved(paleAccent, 0, "dark").colors);
  });

  it("follows Hyprland's corners from square to as round as a tile can be", () => {
    expect(radius(0)).toEqual({ xs: 0, sm: 0, md: 0, lg: 0, xl: 0, panel: 0 });
    expect(radius(14)).toEqual({ xs: 2, sm: 5, md: 7, lg: 9, xl: 12, panel: 14 });
    expect(radius(40)).toEqual(radius(16));
    expect(radius(undefined)).toEqual(radius(12));
  });
});
