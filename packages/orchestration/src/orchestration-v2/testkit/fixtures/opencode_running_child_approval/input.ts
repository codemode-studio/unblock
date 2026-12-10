// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode_running_child_approval/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { OPENCODE_SUBAGENT_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export const OPENCODE_RUNNING_CHILD_APPROVAL_PENDING_SHELL_KEY =
  "opencode-running-child-approval-pending";

export function openCodeRunningChildApprovalInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: OPENCODE_SUBAGENT_PROMPT },
      {
        type: "approve_next_runtime_request",
        shellSnapshotKeyWhilePending: OPENCODE_RUNNING_CHILD_APPROVAL_PENDING_SHELL_KEY,
      },
    ],
  };
}
