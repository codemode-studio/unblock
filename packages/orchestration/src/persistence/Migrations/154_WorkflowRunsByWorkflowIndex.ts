// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/154_WorkflowRunsByWorkflowIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A page of one workflow's runs, newest first, otherwise sorts every run that workflow ever had.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_runs_workflow_started
    ON workflow_runs (workflow, started_at)
  `;
});
