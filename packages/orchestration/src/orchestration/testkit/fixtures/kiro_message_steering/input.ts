// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/kiro_message_steering/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { MESSAGE_STEERING_STEER_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export const KIRO_MESSAGE_STEERING_PROMPT =
  "Run the shell command `sleep 5` once, then respond with exactly: steering fixture initial response";

/** The command keeps the turn running, so the steer lands before Kiro's last step. */
export function kiroMessageSteeringInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "full-access",
    steps: [
      { type: "message", text: KIRO_MESSAGE_STEERING_PROMPT },
      { type: "steer", text: MESSAGE_STEERING_STEER_PROMPT, targetRunIndex: 1 },
    ],
  };
}
