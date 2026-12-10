// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_inbox/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import {
  OPENCODE2_CANCELLED_PROMPT,
  OPENCODE2_QUEUED_PROMPT,
  OPENCODE2_STEER_PROMPT,
  OPENCODE2_STEER_TEXT,
  type OrchestratorFixtureInput,
} from "../shared.ts";

export function openCode2InboxInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: OPENCODE2_STEER_PROMPT },
      { type: "queue_message", text: OPENCODE2_QUEUED_PROMPT },
      { type: "queue_message", text: OPENCODE2_CANCELLED_PROMPT },
      { type: "cancel_queued_run", targetRunIndex: 3 },
      { type: "steer", text: OPENCODE2_STEER_TEXT, targetRunIndex: 1 },
    ],
  };
}
