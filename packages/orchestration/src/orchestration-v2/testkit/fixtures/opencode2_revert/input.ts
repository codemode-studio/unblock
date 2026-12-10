// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_revert/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import {
  OPENCODE2_REVERT_FIRST_PROMPT,
  OPENCODE2_REVERT_SECOND_PROMPT,
  type OrchestratorFixtureInput,
} from "../shared.ts";

export function openCode2RevertInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: OPENCODE2_REVERT_FIRST_PROMPT },
      { type: "message", text: OPENCODE2_REVERT_SECOND_PROMPT },
      { type: "rollback", checkpointScopeSuffix: "root", checkpointSuffix: "1" },
      { type: "await_run_status", targetRunIndex: 2, status: "rolled_back" },
    ],
  };
}
