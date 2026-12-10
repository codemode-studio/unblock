// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/thread_rollback/codex_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypeSequence,
  assertVisibleTurnItemTypeSequence,
  assertVisibleUserMessagesExclude,
  assertVisibleUserMessagesInclude,
  assertUserMessagesInclude,
  projectionFor,
  THREAD_ROLLBACK_AFTER_PROMPT,
  THREAD_ROLLBACK_FIRST_PROMPT,
  THREAD_ROLLBACK_SECOND_PROMPT,
} from "../shared.ts";

export function assertThreadRollbackOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 3,
    runStatuses: ["completed", "rolled_back", "completed"],
  });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertRunOrdinals(projection, [1, 2, 3]);
  assertTurnItemTypeSequence(projection, [
    "user_message",
    "assistant_message",
    "checkpoint",
    "user_message",
    "assistant_message",
    "checkpoint",
    "user_message",
    "assistant_message",
    "checkpoint",
  ]);
  assertVisibleTurnItemTypeSequence(projection, [
    "user_message",
    "assistant_message",
    "checkpoint",
    "user_message",
    "assistant_message",
    "checkpoint",
  ]);
  assertUserMessagesInclude(projection, [
    THREAD_ROLLBACK_FIRST_PROMPT,
    THREAD_ROLLBACK_SECOND_PROMPT,
    THREAD_ROLLBACK_AFTER_PROMPT,
  ]);
  assertVisibleUserMessagesInclude(projection, [
    THREAD_ROLLBACK_FIRST_PROMPT,
    THREAD_ROLLBACK_AFTER_PROMPT,
  ]);
  assertVisibleUserMessagesExclude(projection, [THREAD_ROLLBACK_SECOND_PROMPT]);
  const recall = projection.turnItems.findLast((item) => item.type === "assistant_message");
  assert.include(recall?.type === "assistant_message" ? recall.text : "", "first turn complete");
  assert.notInclude(recall?.type === "assistant_message" ? recall.text : "", "second turn");
  assert.isAtLeast(projection.checkpoints.length, 2);
  assert.isTrue(
    projection.runs.some((run) => run.status === "rolled_back"),
    "rollback must be visible in run state",
  );
}
