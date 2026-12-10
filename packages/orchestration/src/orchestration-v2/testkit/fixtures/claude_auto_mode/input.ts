// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_auto_mode/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_AUTO_MODE_PROMPT = `Use the Write tool once to create auto-mode-fixture.txt containing exactly: auto mode fixture. Then reply exactly: auto mode fixture written. Do not read any files, use the shell, network, or MCP.`;

export function claudeAutoModeInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "auto",
    steps: [{ type: "message", text: CLAUDE_AUTO_MODE_PROMPT }],
  };
}
