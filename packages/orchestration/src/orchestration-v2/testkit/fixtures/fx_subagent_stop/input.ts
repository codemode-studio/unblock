// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/fx_subagent_stop/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { FX_SUBAGENT_STOP_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

/**
 * Supervised: fx never forwards a sub-agent's permission request over ACP,
 * so the sub-agent waits until Stop.
 */
export function fxSubagentStopInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "approval-required",
    steps: [
      { type: "message", text: FX_SUBAGENT_STOP_PROMPT },
      { type: "interrupt", targetRunIndex: 1, waitForTurnItemType: "subagent" },
    ],
  };
}
