// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/101_DelegatedTaskReadIndexes.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DELEGATED_TASK_MESSAGE_CONDITION } from "../../orchestration-v2/delegatedTaskMessage.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Finalizing a delegated task finds its tasks' runs and the child's wakes without reading the
  // child's history. ProjectionStore.getDelegatedChildControls and the delegatedTaskMessagesOnly read
  // must spell the same expressions.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_delegated_task_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.delegatedTaskId'))
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
  `;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_delegated_task_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE ${DELEGATED_TASK_MESSAGE_CONDITION}
  `);
});
