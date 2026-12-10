// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/video.test.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { describe, expect, it } from "vite-plus/test";

import { videoMimeType } from "./video.ts";

describe("videoMimeType", () => {
  it("recognizes a saved video with a generic picker MIME type", () => {
    expect(videoMimeType({ name: "Recording.MOV", mimeType: "application/octet-stream" })).toBe(
      "video/quicktime",
    );
  });

  it("does not treat a TypeScript file the OS labels as MPEG transport stream as video", () => {
    expect(videoMimeType({ name: "clamp.ts", mimeType: "video/mp2t" })).toBeNull();
    expect(videoMimeType({ name: "clamp.ts", mimeType: "video/vnd.dlna.mpeg-tts" })).toBeNull();
  });
});
