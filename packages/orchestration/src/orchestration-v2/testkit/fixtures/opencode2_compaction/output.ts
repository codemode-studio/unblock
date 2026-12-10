// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_compaction/output.ts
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
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_COMPACTION_FIRST_PROMPT,
  OPENCODE2_COMPACTION_RECALL_PROMPT,
  projectionFor,
} from "../shared.ts";

/** session.compact queues a compaction execution that ends /compact; the next turn uses its summary. */
export function assertOpenCode2CompactionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 3,
    runStatuses: ["completed", "completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [
    OPENCODE2_COMPACTION_FIRST_PROMPT,
    "/compact",
    OPENCODE2_COMPACTION_RECALL_PROMPT,
  ]);

  const compactRun = projection.runs[1];
  const compactions = projection.turnItems.filter((item) => item.type === "compaction");
  assert.lengthOf(compactions, 1);
  const [compaction] = compactions;
  assert.equal(compaction?.runId, compactRun?.id);
  assert.equal(compaction?.status, "completed");
  assert.equal(compaction?.title, "Context compacted");
  assert.include(compaction?.type === "compaction" ? compaction.summary : "", "PAPAYA");
  assert.include(compaction?.type === "compaction" ? compaction.summary : "", "## Objective");
  assert.isUndefined(
    projection.turnItems.find(
      (item) => item.type === "assistant_message" && item.runId === compactRun?.id,
    ),
  );
  assertAssistantTextIncludes(projection, "PAPAYA");
  assert.deepEqual(
    projection.providerTurns.map((turn) => turn.status),
    ["completed", "completed", "completed"],
  );
}
