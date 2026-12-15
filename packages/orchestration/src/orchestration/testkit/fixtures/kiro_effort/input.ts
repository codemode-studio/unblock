// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/kiro_effort/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const KIRO_EFFORT_PROMPT = "Respond with exactly: kiro effort";
export const KIRO_EFFORT_MODEL = "claude-opus-5.5";
export const KIRO_EFFORT_LEVEL = "high";

/**
 * One turn on a Kiro model with reasoning effort, the level picked in the
 * thread's model selection. Kiro advertises `effortLevel` only once the
 * written model runs, so the level must go out after that advert.
 */
export function kiroEffortInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: KIRO_EFFORT_PROMPT }] };
}
