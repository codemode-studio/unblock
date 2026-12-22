// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/143_IssueThreadIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // listLinkedIssueThreads walks this instead of parsing every thread's payload.
  // Keep the WHERE identical to that query's; (updated_at DESC, thread_id ASC) matches its ORDER BY.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_issues_idx
    ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL
  `;
});
