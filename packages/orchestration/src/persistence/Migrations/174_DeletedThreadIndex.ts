// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/174_DeletedThreadIndex.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// StorageCleanup's checkpoint and provider log sweeps find the few deleted threads here instead of
// reading the whole threads table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_deleted_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NOT NULL
  `;
});
