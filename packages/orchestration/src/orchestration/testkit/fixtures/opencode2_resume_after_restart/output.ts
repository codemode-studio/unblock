// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_resume_after_restart/output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_RESTART_PROMPT,
  OPENCODE2_RESTART_RECALL_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2ResumeAfterRestartOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["interrupted", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [
    OPENCODE2_RESTART_PROMPT,
    OPENCODE2_RESTART_RECALL_PROMPT,
  ]);
  const [first, second] = projection.runs;
  const shell = projection.turnItems.find(
    (item) => item.type === "command_execution" && item.runId === first?.id,
  );
  assert.deepInclude(shell, { status: "failed", input: "sleep 25 && echo RESUMED" });
  assert.deepEqual(
    projection.providerTurns.map((turn) => turn.status),
    ["interrupted", "completed"],
  );
  const reply = projection.turnItems.find(
    (item) => item.type === "assistant_message" && item.runId === second?.id,
  );
  assert.include(reply?.type === "assistant_message" ? reply.text : "", "sleep 25");
  assert.lengthOf(projection.providerThreads, 1);
}
