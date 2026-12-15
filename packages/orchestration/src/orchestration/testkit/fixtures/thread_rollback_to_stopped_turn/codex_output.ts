// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/thread_rollback_to_stopped_turn/codex_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertVisibleUserMessagesExclude,
  assertVisibleUserMessagesInclude,
  projectionFor,
  THREAD_ROLLBACK_AFTER_PROMPT,
  THREAD_ROLLBACK_FIRST_PROMPT,
  THREAD_ROLLBACK_SECOND_PROMPT,
  TURN_INTERRUPT_MID_TOOL_PROMPT,
} from "../shared.ts";

export function assertThreadRollbackToStoppedTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 4,
    runStatuses: ["completed", "interrupted", "rolled_back", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertRunOrdinals(projection, [1, 2, 3, 4]);

  const stoppedRun = projection.runs.find((run) => run.ordinal === 2);
  const stoppedCheckpoint = projection.checkpoints.find(
    (checkpoint) => checkpoint.appRunOrdinal === 2,
  );
  assert.equal(stoppedCheckpoint?.status, "ready");
  assert.equal(stoppedCheckpoint?.runId, stoppedRun?.id);
  assert.equal(stoppedRun?.checkpointId, stoppedCheckpoint?.id);

  const revert = transcript.entries.find(
    (entry) =>
      entry.type === "expect_outbound" &&
      typeof entry.frame === "object" &&
      entry.frame !== null &&
      Reflect.get(entry.frame, "method") === "thread/revert",
  );
  assert.isDefined(revert, "rollback must revert the Codex thread");

  assertVisibleUserMessagesInclude(projection, [
    THREAD_ROLLBACK_FIRST_PROMPT,
    TURN_INTERRUPT_MID_TOOL_PROMPT,
    THREAD_ROLLBACK_AFTER_PROMPT,
  ]);
  assertVisibleUserMessagesExclude(projection, [THREAD_ROLLBACK_SECOND_PROMPT]);

  const recall = projection.turnItems.findLast((item) => item.type === "assistant_message");
  const recallText = recall?.type === "assistant_message" ? recall.text : "";
  assert.include(recallText, "rollback fixture first turn complete");
  assert.include(recallText, "interrupt fixture tool started");
  assert.notInclude(recallText, "rollback fixture second turn complete");
}
