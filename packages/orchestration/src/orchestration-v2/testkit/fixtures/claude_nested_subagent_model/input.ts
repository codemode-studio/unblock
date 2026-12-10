// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_nested_subagent_model/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_NESTED_SUBAGENT_MODEL_PROMPT = [
  "Live-test nested subagents. Do exactly this, with no extra steps.",
  "",
  '1) Call the Agent tool once with subagent_type "general-purpose", model "haiku", run_in_background false, and this prompt:',
  '   "Call the Agent tool once with subagent_type \\"general-purpose\\", run_in_background false, no model parameter, and the prompt: Reply with exactly NESTED_LEAF_OK. Then reply with exactly what that agent said."',
  "2) When it finishes, reply with exactly what it said.",
].join("\n");

export function claudeNestedSubagentModelInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: CLAUDE_NESTED_SUBAGENT_MODEL_PROMPT }],
  };
}
