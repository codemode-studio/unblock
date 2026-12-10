// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_local_bash_task/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { CLAUDE_LOCAL_BASH_TASK_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function claudeLocalBashTaskInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: CLAUDE_LOCAL_BASH_TASK_PROMPT }],
  };
}
