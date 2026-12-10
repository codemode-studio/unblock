// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/image.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { describe, expect, it } from "vite-plus/test";

import { imageMimeType, isSvgAttachment } from "./image.ts";

describe("isSvgAttachment", () => {
  it("recognizes SVG previews without promoting them to provider images", () => {
    for (const mimeType of [
      "image/svg+xml",
      "IMAGE/SVG+XML; charset=utf-8",
      "",
      "application/octet-stream",
    ]) {
      const attachment = { name: "diagram.SVG", mimeType };
      expect(isSvgAttachment(attachment)).toBe(true);
      expect(imageMimeType(attachment)).toBeNull();
    }
    expect(isSvgAttachment({ name: "diagram.svg", mimeType: "application/pdf" })).toBe(false);
    expect(isSvgAttachment({ name: "photo.png", mimeType: "image/png" })).toBe(false);
  });
});
