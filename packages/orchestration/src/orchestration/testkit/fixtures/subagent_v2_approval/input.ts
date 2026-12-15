// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/subagent_v2_approval/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { SUBAGENT_V2_APPROVAL_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export const SUBAGENT_APPROVAL_PENDING_SHELL_KEY = "subagent-approval-pending";

export const SUBAGENT_V2_APPROVAL_POLICY = {
  approvalPolicy: "untrusted",
  sandboxPolicy: { type: "readOnly" },
} as const;

export function subagentV2ApprovalInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: SUBAGENT_V2_APPROVAL_PROMPT },
      {
        type: "approve_next_runtime_request",
        shellSnapshotKeyWhilePending: SUBAGENT_APPROVAL_PENDING_SHELL_KEY,
      },
    ],
  };
}
