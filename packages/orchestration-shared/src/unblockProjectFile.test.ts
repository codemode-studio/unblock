// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/t3ProjectFile.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { UnblockProjectFileFromJson } from "./unblockProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(UnblockProjectFileFromJson);

describe("UnblockProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});
