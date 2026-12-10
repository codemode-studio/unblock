// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_background_wake_before_queued_prompt/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import {
  CLAUDE_BACKGROUND_SUBAGENT_LIFECYCLE_FINAL_PROMPT,
  CLAUDE_BACKGROUND_SUBAGENT_LIFECYCLE_RESUME_PROMPT,
  CLAUDE_BACKGROUND_SUBAGENT_LIFECYCLE_STOP_PROMPT,
} from "../claude_background_subagent_lifecycle/input.ts";
import type { OrchestratorFixtureInput } from "../shared.ts";

// The stopped notification arrives during the stop turn; its queued CLI wake precedes the immediately offered resume prompt.
export const CLAUDE_BACKGROUND_WAKE_BEFORE_QUEUED_PROMPT_LAUNCH_PROMPT = [
  "Live-test background subagents. You must call the Agent tool before replying. Do exactly this, with no extra steps.",
  "",
  "1) In one message, make TWO Agent tool calls that launch general-purpose subagents, both with run_in_background set to true:",
  '   - description "Agent A", model "haiku", prompt: "Reply with exactly: A_FIRST"',
  '   - description "Agent B", prompt: "Run this exact command with the Bash tool: sleep 60 && echo B_DONE. Then reply with exactly: B_FINAL"',
  "2) After both calls return, reply with exactly LAUNCHED and stop. Do not wait for them or check on them.",
  "3) When Agent A's completion is reported, reply with exactly A_REPORTED and stop.",
].join("\n");

export function claudeBackgroundWakeBeforeQueuedPromptInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: CLAUDE_BACKGROUND_WAKE_BEFORE_QUEUED_PROMPT_LAUNCH_PROMPT },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
      { type: "message", text: CLAUDE_BACKGROUND_SUBAGENT_LIFECYCLE_STOP_PROMPT },
      { type: "message", text: CLAUDE_BACKGROUND_SUBAGENT_LIFECYCLE_RESUME_PROMPT },
      { type: "message", text: CLAUDE_BACKGROUND_SUBAGENT_LIFECYCLE_FINAL_PROMPT },
    ],
  };
}
