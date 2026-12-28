import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";
import { APP_ICONS_DIR, MYNAUI_ICONS, sourceSvg } from "./mynaui-icons.ts";

const icons = path.join(import.meta.dirname, "../apps/app/src/icons.rs");

const channels = (hex: string) =>
  [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
const hasHue = (hex: string) => Math.max(...channels(hex)) - Math.min(...channels(hex)) > 24;
const isWhiteOrBlack = (hex: string) =>
  Math.min(...channels(hex)) > 220 || Math.max(...channels(hex)) < 32;

it("a black or white mark takes its ink from the theme, so it shows on light and dark", () => {
  const source = fs.readFileSync(icons, "utf8");
  const brandFiles = [...source.matchAll(/brand_icon!\("[^"]+",\s*"([^"]+)"\)/g)].map(
    ([, file = ""]) => path.join(path.dirname(icons), file),
  );
  const mynaFiles = Object.keys(MYNAUI_ICONS).flatMap((name) => [
    path.join(APP_ICONS_DIR, "regular", `${name}.svg`),
    path.join(APP_ICONS_DIR, "solid", `${name}.svg`),
  ]);
  const files = [...brandFiles, ...mynaFiles];
  expect(brandFiles.length).toBeGreaterThan(20);
  expect(mynaFiles.length).toBeGreaterThan(100);
  const fixed = files.filter((file) => {
    const paints = [
      ...fs.readFileSync(file, "utf8").matchAll(/(?:fill|stroke|stop-color)="#([\da-f]{6})"/gi),
    ].map(([, hex = ""]) => hex);
    return paints.some(isWhiteOrBlack) && !paints.some(hasHue);
  });
  expect(fixed.map((file) => path.basename(file))).toEqual([]);
});

it("every built-in extension names an icon the app draws, instead of falling back to the puzzle", () => {
  const drawn = new Set(
    [...fs.readFileSync(icons, "utf8").matchAll(/(?:myna_icon|brand_icon)!\(\s*"([^"]+)"/g)].map(
      ([, name = ""]) => name,
    ),
  );
  drawn.add("antigravity");
  const folder = path.join(import.meta.dirname, "../extensions");
  const missing = fs.readdirSync(folder).filter((id) => {
    const { icon } = JSON.parse(fs.readFileSync(path.join(folder, id, "extension.json"), "utf8"));
    return !drawn.has(icon);
  });
  expect(missing).toEqual([]);
});

it("every MynaUI icon in apps/app/icons matches @mynaui/icons regular and solid sources", () => {
  for (const variant of ["regular", "solid"] as const) {
    const dir = path.join(APP_ICONS_DIR, variant);
    const onDisk = fs.readdirSync(dir).toSorted();
    const expected = Object.keys(MYNAUI_ICONS)
      .map((name) => `${name}.svg`)
      .toSorted();
    expect(onDisk).toEqual(expected);
    for (const [name, mynaName] of Object.entries(MYNAUI_ICONS)) {
      const actual = fs.readFileSync(path.join(dir, `${name}.svg`), "utf8");
      expect(actual, `${variant}/${name}.svg drifted from @mynaui/icons/${mynaName}.svg`).toBe(
        sourceSvg(variant, mynaName),
      );
    }
  }
});
