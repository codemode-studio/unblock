// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/subagent_v2/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import {
  SUBAGENT_V2_PROMPT,
  SUBAGENT_V2_NESTED_PROMPT,
  type OrchestratorFixtureInput,
} from "../shared.ts";

export function subagentV2Input(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: SUBAGENT_V2_PROMPT }],
  };
}

export function subagentV2NestedInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: SUBAGENT_V2_NESTED_PROMPT }],
  };
}
