// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/123_WorkflowRunTagIndex.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// tags_json sits after the large input_json in each row, so filtering a status by tag read every
// run's input overflow pages. With tags in the index, only matching runs are read.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_runs_status_tags
    ON workflow_runs (status, started_at, tags_json)
  `;
});
