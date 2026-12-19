import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const root = path.dirname(import.meta.dirname);

const read = (pattern: string) =>
  fs.globSync(pattern, { cwd: root }).map((file) => ({
    file,
    text: fs.readFileSync(path.join(root, file), "utf8"),
  }));

const drawings: Record<string, number[]> = {
  "extensions/themes/views/settings.js": [1, 2, 3, 4, 6],
  "extensions/threads/views/thread.js": [1],
};

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

const enclosingObject = (text: string, at: number) => {
  let start = at;
  for (let depth = 0; start > 0; start--) {
    if (text[start] === "}") depth++;
    else if (text[start] === "{" && depth-- === 0) break;
  }
  let end = at;
  for (let depth = 0; end < text.length; end++) {
    if (text[end] === "{") depth++;
    else if (text[end] === "}" && depth-- === 0) break;
  }
  return text.slice(start, end + 1);
};

const isRound = (object: string, value: number) =>
  [...object.matchAll(/\b(?:w|h|size):\s*(\d+(?:\.\d+)?)\s*[,}]/g)].some(
    ([, side]) => Number(side) === value * 2,
  );

const offScale = (file: string, text: string) =>
  [
    ...text.matchAll(/\b\w*(?:radius|Radius|corner|Corner)\s*[:=]\s*(\d+(?:\.\d+)?)\s*[,}\n)]/g),
  ].flatMap((match) => {
    const value = Number(match[1]);
    if (value === 0 || drawings[file]?.includes(value)) return [];
    if (isRound(enclosingObject(text, match.index), value)) return [];
    return [`${file}:${lineOf(text, match.index)} ${value}`];
  });

describe("corner radius", () => {
  it("views take every corner from the radius scale", () => {
    const sources = [
      ...read("apps/app/views/**/*.js"),
      ...read("apps/app/examples/**/*.js"),
      ...read("extensions/*/views/**/*.js"),
    ];
    expect(sources.length).toBeGreaterThan(30);
    expect(sources.flatMap(({ file, text }) => offScale(file, text))).toEqual([]);
  });

  it("the desktop's own drawing takes every corner from the radius scale", () => {
    const literals = read("apps/app/src/**/*.rs").flatMap(({ file, text }) =>
      [...text.matchAll(/\.(?:radius|clip_rounded|code_block_radius)\(\s*(\d+(?:\.\d*)?)\s*\)/g)]
        .filter(([, value]) => Number(value) !== 0)
        .map((match) => `${file}:${lineOf(text, match.index)} ${match[1]}`),
    );
    expect(literals).toEqual([]);
  });
});
