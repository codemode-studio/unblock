// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/assistantInsights.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { visitMarkdownLines } from "./markdownLinks.ts";

export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  if (!text.includes("★ Insight")) return false;
  // An insight quoted inside a code block stays code, so it turns nothing on.
  let prose = "";
  // The scanner splits on LF only, so lone CR line endings become LF first.
  const source = text.replace(/^\uFEFF/u, "").replace(/\r(?!\n)/gu, "\n");
  visitMarkdownLines(source, (line, start, code) => {
    if (!code) prose += line + (source[start + line.length] === "\n" ? "\n" : "");
  });
  return /^★ Insight(?:\s|─)|(?<![^\r\n])`★ Insight[ \t]+─{3,}`[ \t]*(?![^\r\n])/mu.test(prose);
}
