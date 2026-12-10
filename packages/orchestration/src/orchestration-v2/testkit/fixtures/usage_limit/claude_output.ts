// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/usage_limit/claude_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

/** The usage-limit failure Claude reports through a CLIProxyAPI hub with every account spent. */
function claudeUsageLimitFailure(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["failed"] });
  const error = projectionFor(result, transcript.scenario).turnItems.find(
    (item) => item.type === "error",
  );
  if (error?.type !== "error") throw new Error("expected an error turn item");
  assert.equal(error.failure.class, "usage_limit");
  assert.equal(error.failure.code, "api_error_429");
  return error.failure;
}

export function assertClaudeUsageLimitOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  // The hub drops the upstream rate-limit headers, so the CLI reports no reset time.
  assert.isNull(claudeUsageLimitFailure(result, transcript).resetAt);
}
