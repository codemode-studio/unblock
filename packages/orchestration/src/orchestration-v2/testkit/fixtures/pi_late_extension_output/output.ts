// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/pi_late_extension_output/output.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

export function assertPiLateExtensionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  const notices = projection.turnItems.flatMap((item) =>
    item.type === "system_notice" ? [[item.runId, item.message, item.level]] : [],
  );
  assert.deepEqual(notices, [
    [projection.runs[0]?.id, "Late notice", "warning"],
    [projection.runs[1]?.id, "Late summary", "info"],
  ]);
}
