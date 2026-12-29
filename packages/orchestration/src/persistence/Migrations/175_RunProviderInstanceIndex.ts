// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/175_RunProviderInstanceIndex.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Lets ProjectionStore.completedCommandRunFloor see whether a thread ever ran on another
  // provider instance without reading all of its runs.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_thread_instance_idx
    ON orchestration_v2_projection_runs(thread_id, provider_instance_id)
  `;
});
