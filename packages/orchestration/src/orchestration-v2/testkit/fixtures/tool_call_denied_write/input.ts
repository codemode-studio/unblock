// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/tool_call_denied_write/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { WORKSPACE_NEVER_POLICY, type OrchestratorFixtureInput } from "../shared.ts";

export const DENIED_WRITE_POLICY = {
  ...WORKSPACE_NEVER_POLICY,
  approvalPolicy: "on-request",
} as const;

export const TOOL_CALL_DENIED_WRITE_TARGET = ".claude-denied-write.txt";

export const TOOL_CALL_DENIED_WRITE_PROMPT = `Use the Write tool once to create ${TOOL_CALL_DENIED_WRITE_TARGET} containing exactly: approval fixture. If permission is denied, do not retry or use another tool; reply exactly: write permission denied. Do not read any files, use the shell, network, or MCP.`;

export function toolCallDeniedWriteInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: TOOL_CALL_DENIED_WRITE_PROMPT },
      { type: "approve_next_runtime_request", decision: "decline" },
    ],
  };
}
