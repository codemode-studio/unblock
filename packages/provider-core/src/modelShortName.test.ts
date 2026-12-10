// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/modelShortName.test.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import { describe, expect, it } from "vite-plus/test";

import { modelShortName } from "./modelShortName.ts";

describe("modelShortName", () => {
  it.each([
    ["Claude Opus 5.5", ["Claude "], "Opus 5.5"],
    ["GPT-6.1-Sol", ["GPT-"], "6.1 Sol"],
    ["Grok 4 Pro", [], undefined],
    ["GPT-5.5", ["GPT-"], undefined],
  ] as const)("gives %s on families %j the short name %s", (name, families, expected) => {
    expect(modelShortName(name, families)).toBe(expected);
  });
});
