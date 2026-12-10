// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/proposed_plan/cursor_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertExecutionNodeKinds,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  projectionFor,
  PROPOSED_PLAN_PROMPT,
} from "../shared.ts";

export function assertProposedPlanCursorOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertRunOrdinals(projection, [1]);
  assertExecutionNodeKinds(projection, ["root_turn", "plan", "subagent", "tool_call"]);
  assertTurnItemTypes(projection, ["user_message", "subagent", "file_search", "proposed_plan"]);
  assertUserMessagesInclude(projection, [PROPOSED_PLAN_PROMPT]);

  const proposedPlans = projection.plans.filter((plan) => plan.kind === "proposed_plan");
  assert.isAtLeast(proposedPlans.length, 1);
  assert.include(proposedPlans.at(-1)?.markdown, "Deterministic Replay Fixtures");

  const proposedPlanItems = projection.turnItems.filter((item) => item.type === "proposed_plan");
  assert.isAtLeast(proposedPlanItems.length, 1);
  assert.equal(proposedPlanItems.at(-1)?.streaming, false);
  assert.isAtLeast(projection.subagents.length, 1);
}
