// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/proposed_plan/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { PROPOSED_PLAN_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function proposedPlanInput(): OrchestratorFixtureInput {
  return {
    interactionMode: "plan",
    steps: [{ type: "message", text: PROPOSED_PLAN_PROMPT }],
  };
}
