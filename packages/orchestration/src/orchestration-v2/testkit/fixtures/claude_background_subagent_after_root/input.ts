// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_background_subagent_after_root/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { claudeBackgroundWakeResultLabel } from "../../../Adapters/ClaudeAdapterV2.testkit.ts";
import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT = [
  "Live-test a background subagent that keeps working after your turn ends. Do exactly this, with no extra steps.",
  "",
  "1) Use the Agent tool with run_in_background set to true to launch ONE general-purpose subagent with this prompt:",
  '   "Do 2 steps. Before each step, write exactly one line: SUB_STEP_N (N = 1, then 2). Then run this exact command with the Bash tool: sleep 3 && echo SUB_DONE_N. After both steps, reply with exactly: SUB_FINAL_REPORT"',
  "2) Immediately after launching it, reply with exactly ROOT_STARTED and stop. Do not wait for it or check on it.",
  "3) When its completion is reported, reply with exactly ROOT_WAKE_DONE and stop.",
].join("\n");

export function claudeBackgroundSubagentAfterRootInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT },
      {
        type: "await_run_status",
        targetRunIndex: 2,
        status: "running",
        waitForTurnItemType: "assistant_message",
      },
      { type: "release_replay_gate", label: claudeBackgroundWakeResultLabel(1) },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}
