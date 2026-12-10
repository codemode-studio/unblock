// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/todo_list/codex_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertExecutionNodeKinds,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  projectionFor,
  TODO_LIST_PROMPT,
} from "../shared.ts";

export function assertTodoListOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertRunOrdinals(projection, [1]);
  assertExecutionNodeKinds(projection, ["root_turn", "todo_list", "tool_call"]);
  assertTurnItemTypes(projection, ["user_message", "todo_list", "command_execution"]);
  assertUserMessagesInclude(projection, [TODO_LIST_PROMPT]);
  assertAssistantTextIncludes(projection, "todo list fixture complete");

  const todoLists = projection.plans.filter((plan) => plan.kind === "todo_list");
  assert.isAtLeast(todoLists.length, 1);
  assert.deepEqual(
    todoLists.at(-1)?.steps.map((step) => step.status),
    ["completed", "completed", "completed"],
  );
  // A completed run must not leave its plan snapshot items running.
  assert.deepEqual(
    projection.turnItems
      .filter((item) => item.type === "todo_list")
      .map((item) => item.status)
      .filter((status) => status !== "completed"),
    [],
  );
}
