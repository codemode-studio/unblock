// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_missing_step_usage/output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

export function assertOpenCode2MissingStepUsageOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const [providerTurn] = projectionFor(result, transcript.scenario).providerTurns;
  assert.equal(providerTurn?.status, "completed");
  // The measured step survives; the step without a report keeps the turn total partial.
  assert.deepInclude(providerTurn?.turnTokenUsage, {
    usageStatus: "partial",
    inputTokens: 8701 + 489,
    outputTokens: 113 + 147,
    reasoningTokens: 147,
    models: ["opencode/space-bunny-free"],
  });
}
