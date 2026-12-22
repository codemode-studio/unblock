import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";

const icons = path.join(import.meta.dirname, "../apps/app/src/icons.rs");

const channels = (hex: string) =>
  [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
const hasHue = (hex: string) => Math.max(...channels(hex)) - Math.min(...channels(hex)) > 24;
const isWhiteOrBlack = (hex: string) =>
  Math.min(...channels(hex)) > 220 || Math.max(...channels(hex)) < 32;

it("a black or white mark takes its ink from the theme, so it shows on light and dark", () => {
  const files = [...fs.readFileSync(icons, "utf8").matchAll(/include_str!\("([^"]+)"\)/g)].map(
    ([, file = ""]) => path.join(path.dirname(icons), file),
  );
  expect(files.length).toBeGreaterThan(50);
  const fixed = files.filter((file) => {
    const paints = [
      ...fs.readFileSync(file, "utf8").matchAll(/(?:fill|stroke|stop-color)="#([\da-f]{6})"/gi),
    ].map(([, hex = ""]) => hex);
    return paints.some(isWhiteOrBlack) && !paints.some(hasHue);
  });
  expect(fixed.map((file) => path.basename(file))).toEqual([]);
});
