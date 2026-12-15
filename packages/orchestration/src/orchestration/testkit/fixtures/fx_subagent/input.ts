// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/fx_subagent/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { SUBAGENT_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

/**
 * fx's Auto mode. In Supervised, fx 0.0.14 parks a sub-agent that needs
 * approval and never forwards the request over ACP, so the turn waits for Stop.
 */
export function fxSubagentInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "auto",
    steps: [{ type: "message", text: SUBAGENT_PROMPT }],
  };
}
