// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_compact_after_peer_turn/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_COMPACT_FIRST_PROMPT = "Reply with exactly: compact probe first turn";
// Held until the continuation run settles, as the CLI process outlives it.
const CLAUDE_COMPACT_LAST_FRAME_LABEL = "command_lifecycle:compact-completed";

// Splice a peer-origin turn before live Claude 2.1.285 /compact frames to model queued compaction.
export function claudeCompactAfterPeerTurnInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: CLAUDE_COMPACT_FIRST_PROMPT },
      { type: "message", text: "/compact" },
      { type: "await_run_status", targetRunIndex: 3, status: "completed" },
      { type: "release_replay_gate", label: CLAUDE_COMPACT_LAST_FRAME_LABEL },
    ],
  };
}

export function claudeCompactAfterPeerTurnNoEchoInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: CLAUDE_COMPACT_FIRST_PROMPT },
      { type: "message", text: "/compact" },
    ],
  };
}
