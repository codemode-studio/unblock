// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/167_RemoteDelegatedTaskIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  OPEN_REMOTE_DELEGATED_TASK,
  REMOTE_DELEGATED_TASK_CONDITION,
} from "../../orchestration/remoteDelegatedTask.ts";

/**
 * The active shell index reads remote delegated tasks' threads from this index alone, and startup
 * recovery seeks the open ones. Neither parses the payloads of the thousands automations finish.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_idx
    ON orchestration_v2_projection_subagents(${OPEN_REMOTE_DELEGATED_TASK}, thread_id)
    WHERE ${REMOTE_DELEGATED_TASK_CONDITION}
  `);
});
