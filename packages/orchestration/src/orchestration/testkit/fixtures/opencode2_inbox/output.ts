// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_inbox/output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessageInputIntents,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_CANCELLED_PROMPT,
  OPENCODE2_QUEUED_PROMPT,
  OPENCODE2_STEER_PROMPT,
  OPENCODE2_STEER_TEXT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2InboxOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 3,
    providerTurnCountAtLeast: 2,
    runStatuses: ["completed", "completed", "cancelled"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [
    OPENCODE2_STEER_PROMPT,
    OPENCODE2_STEER_TEXT,
    OPENCODE2_QUEUED_PROMPT,
  ]);
  assertUserMessageInputIntents(projection, ["turn_start", "steer", "queued_turn"]);
  assertAssistantTextIncludes(projection, "STEERED");
  assertAssistantTextIncludes(projection, "QUEUED_B");
  assert.notInclude(
    projection.turnItems.flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
    OPENCODE2_CANCELLED_PROMPT,
  );

  const [first, queued] = projection.runs.toSorted((left, right) => left.ordinal - right.ordinal);
  const turnOf = (run: typeof first) =>
    projection.providerTurns.filter((turn) => turn.runAttemptId === run?.activeAttemptId);
  assert.deepEqual(
    [turnOf(first).map((turn) => turn.status), turnOf(queued).map((turn) => turn.status)],
    [["completed"], ["completed"]],
  );
  const steered = projection.turnItems.find(
    (item) => item.type === "assistant_message" && item.text.includes("STEERED"),
  );
  assert.equal(steered?.runId, first?.id);
  const shell = projection.turnItems.find((item) => item.type === "command_execution");
  assert.deepEqual([shell?.status, shell?.runId], ["completed", first?.id]);

  for (const turn of [...turnOf(first), ...turnOf(queued)]) {
    assert.match(turn.nativeTurnRef?.nativeId ?? "", /^msg_un_turn_/);
  }
}
