// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/markdownWindowsPaths.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";

import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";

it.each([[String.raw`C:\R&D folder\.ade\shot.png`, String.raw`C:\R&D folder\.ade\shot.png`]])(
  "preserves separators and decodes references once in %s",
  (authored, expected) => {
    const parser = unified().use(remarkParse).use(remarkKeepWindowsPaths);
    for (const prefix of ["", "!"]) {
      expect(parser.parse(`${prefix}[shot](<${authored}>)`)).toMatchObject({
        children: [{ children: [{ url: expected }] }],
      });
    }
    expect(parser.parse(`[shot]: <${authored}>`)).toMatchObject({
      children: [{ type: "definition", url: expected }],
    });
  },
);

it("decodes prose escapes after an escaped drive colon, as copied chat text writes them", () => {
  const parser = unified().use(remarkParse).use(remarkKeepWindowsPaths);
  expect(parser.parse(String.raw`C\:\proj\\\_\_init\_\_.py and C:\me\.ade\shot.png`)).toMatchObject({
    children: [{ children: [{ value: String.raw`C:\proj\__init__.py and C:\me\.ade\shot.png` }] }],
  });
});
