// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-fx/src/server/adapter.test.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-fx/LICENSE-T3CODE.

import { describe, expect, it } from "@effect/vitest";

import { fxSubagentOutcome } from "./adapter.ts";

describe("fx subagent replies", () => {
  it.each([0])("recovers incomplete Unicode escapes after %i literal backslashes", (slashes) => {
    for (const digits of ["", "0", "00", "000"]) {
      const prefix = "reply" + "\\".repeat(slashes * 2);
      expect(fxSubagentOutcome('{"ok":true,"result":"' + prefix + "\\u" + digits)).toEqual({
        ok: true,
        result: "reply" + "\\".repeat(slashes) + "…",
      });
    }
  });

  it.each([
    ['{"ok":true,"result":"hello', { ok: true, result: "hello…" }],
    ['{"ok":false,"result":null}', { ok: false, result: null }],
    ['{"unexpected":"body"}', undefined],
  ])("retains existing normalization for %s", (text, expected) => {
    expect(fxSubagentOutcome(text)).toEqual(expected);
  });
});
