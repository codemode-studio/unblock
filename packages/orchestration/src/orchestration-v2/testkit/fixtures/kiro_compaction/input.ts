// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/kiro_compaction/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const KIRO_COMPACTION_MARKER = "compaction-marker-7K2V";

export function kiroCompactionInput(): OrchestratorFixtureInput {
  return {
    steps: [
      {
        type: "message",
        text: `Remember the opaque marker ${KIRO_COMPACTION_MARKER} for later. Respond with exactly: compaction marker stored`,
      },
      { type: "message", text: "/compact" },
      {
        type: "message",
        text: "Return the opaque marker I asked you to remember. Respond with only the marker.",
      },
    ],
  };
}
