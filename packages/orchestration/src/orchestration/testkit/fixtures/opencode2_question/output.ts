// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/opencode2_question/output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypeSequence,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_QUESTION_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2QuestionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [OPENCODE2_QUESTION_PROMPT]);
  assertTurnItemTypeSequence(projection, [
    "user_message",
    "assistant_message",
    "user_input_request",
    "assistant_message",
    "checkpoint",
  ]);
  assertAssistantTextIncludes(projection, "blue");

  const [request] = projection.runtimeRequests;
  assert.lengthOf(projection.runtimeRequests, 1);
  assert.deepInclude(request, { kind: "user_input", status: "resolved" });
  assert.deepEqual(request?.answers, { q0: "blue" });

  const item = projection.turnItems.find((candidate) => candidate.type === "user_input_request");
  assert.equal(item?.status, "completed");
  assert.deepEqual(item?.type === "user_input_request" ? item.questions : [], [
    {
      id: "q0",
      header: "Color preference",
      question: "Which color do you prefer?",
      options: [
        { label: "Red", description: "Choose the color red", value: "Red" },
        { label: "Blue", description: "Choose the color blue", value: "Blue" },
      ],
      multiSelect: false,
      allowCustomAnswer: true,
    },
  ]);
}
