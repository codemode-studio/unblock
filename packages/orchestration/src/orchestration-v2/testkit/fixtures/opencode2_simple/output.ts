// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_simple/output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypeSequence,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_SIMPLE_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2SimpleOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertTurnItemTypeSequence(projection, [
    "user_message",
    "reasoning",
    "assistant_message",
    "checkpoint",
  ]);
  assertUserMessagesInclude(projection, [OPENCODE2_SIMPLE_PROMPT]);
  assertAssistantTextIncludes(projection, "391 is not prime: it's the product 17 × 23.");

  const reasoning = projection.turnItems.find((item) => item.type === "reasoning");
  assert.include(reasoning?.type === "reasoning" ? reasoning.text : "", "17×23 = 391");

  const [providerTurn] = projection.providerTurns;
  assert.equal(providerTurn?.status, "completed");
  assert.deepInclude(providerTurn?.turnTokenUsage, {
    usageStatus: "complete",
    inputTokens: 8701 + 489,
    cachedInputTokens: 489,
    outputTokens: 113 + 147,
    reasoningTokens: 147,
    models: ["opencode/space-bunny-free"],
  });
  assert.deepInclude(providerTurn?.tokenUsage, {
    usedTokens: 8701 + 489 + 113,
    maxTokens: 524288,
  });
}
