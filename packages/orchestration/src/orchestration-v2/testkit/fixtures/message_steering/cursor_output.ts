// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/message_steering/cursor_output.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@unblock/orchestration-contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertRuntimeRequestCounts,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessageInputIntents,
  assertUserMessagesInclude,
  MESSAGE_STEERING_INITIAL_PROMPT,
  MESSAGE_STEERING_STEER_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertCursorMessageSteeringOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assert.equal(transcript.provider, "cursor");
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertTurnItemTypes(projection, ["user_message", "assistant_message"]);
  assertRuntimeRequestCounts(projection, { total: 0 });
  assertUserMessagesInclude(projection, [
    MESSAGE_STEERING_INITIAL_PROMPT,
    MESSAGE_STEERING_STEER_PROMPT,
  ]);
  assertUserMessageInputIntents(projection, ["turn_start", "steer"]);
  assertAssistantTextIncludes(projection, "steering fixture observed");

  assert.lengthOf(projection.runs, 1, "steering must preserve the app run");
  const nativeSteer = transcript.entries.some(
    (entry) =>
      entry.type === "expect_outbound" &&
      typeof entry.frame === "object" &&
      entry.frame !== null &&
      Reflect.get(entry.frame, "type") === "run.steer",
  );
  assert.deepEqual(
    projection.attempts.map((attempt) => [attempt.reason, attempt.status]),
    nativeSteer
      ? [["initial", "completed"]]
      : [
          ["initial", "superseded"],
          ["steering_restart", "completed"],
        ],
  );
  assert.deepEqual(
    projection.providerTurns.map((turn) => turn.status),
    nativeSteer ? ["completed"] : ["interrupted", "completed"],
  );
  assert.equal(projection.runs[0]?.activeAttemptId, projection.attempts.at(-1)?.id);
  assert.equal(projection.runs[0]?.rootNodeId, projection.attempts.at(-1)?.rootNodeId);
  assert.isFalse(
    projection.turnItems.some(
      (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
    ),
    "steer supersede must not project run_interrupt_* items (those are hard Stop only)",
  );
}
