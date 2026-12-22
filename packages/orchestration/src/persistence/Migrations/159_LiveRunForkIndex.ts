// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/159_LiveRunForkIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Lets thread purges and checkpoint cleanup visit live run forks instead of every live thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_live_run_fork_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    )
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
  `;
});
