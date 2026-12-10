// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/acp_titled_multiselect/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const ACP_TITLED_MULTISELECT_PROMPT =
  "Ask which areas this fixture should cover, allowing several. After receiving the answer, respond exactly: titled multi-select fixture complete";

/**
 * An ACP form elicitation whose multi-select lists titled `anyOf` options.
 * The client submits option values, including one the form never offered.
 */
export function acpTitledMultiSelectInput(): OrchestratorFixtureInput {
  return {
    interactionMode: "plan",
    steps: [
      { type: "message", text: ACP_TITLED_MULTISELECT_PROMPT },
      {
        type: "answer_next_user_input_request",
        answers: { fixture_areas: ["ui", "unknown", "schemas"] },
      },
    ],
  };
}
