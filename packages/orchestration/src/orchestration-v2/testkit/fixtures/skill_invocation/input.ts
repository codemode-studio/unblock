// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/skill_invocation/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { SKILL_INVOCATION_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export const SKILL_INVOCATION_FINAL = "review skill fixture complete";

export function skillInvocationInput(): OrchestratorFixtureInput {
  return {
    workspaceFiles: {
      ".cursor/skills/review/SKILL.md": [
        "---",
        "name: review",
        "description: Review the named file for the skill invocation fixture.",
        "---",
        "Do not use any tools. Respond with exactly: review skill fixture complete",
        "",
      ].join("\n"),
    },
    steps: [{ type: "message", text: SKILL_INVOCATION_PROMPT }],
  };
}
