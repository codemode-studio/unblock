// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/skill_invocation/cursor_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  projectionFor,
  SKILL_INVOCATION_CURSOR_MESSAGE,
  SKILL_INVOCATION_PROMPT,
} from "../shared.ts";
import { SKILL_INVOCATION_FINAL } from "./input.ts";

export function assertSkillInvocationCursorOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const sentMessages = transcript.entries.flatMap((entry) => {
    if (entry.type !== "expect_outbound") return [];
    const frame = entry.frame as { readonly type?: unknown; readonly message?: unknown };
    return frame.type === "run.start" && typeof frame.message === "string" ? [frame.message] : [];
  });
  assert.lengthOf(sentMessages, 1);
  assert.isTrue(
    sentMessages[0]?.startsWith(`${SKILL_INVOCATION_CURSOR_MESSAGE}\n\n`),
    "discovered $skill mentions must reach Cursor as native slash invocations",
  );

  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [SKILL_INVOCATION_PROMPT]);
  assertAssistantTextIncludes(projection, SKILL_INVOCATION_FINAL);
}
