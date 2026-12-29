// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/189_SharedSessionSubagentIndexes.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Commands look for a thread's subagents among all provider threads of a session it shares. With
// the IDs in both indexes, that lookup reads no table row; the names stay for INDEXED BY.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_provider_threads_session_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_session_idx
    ON orchestration_v2_projection_provider_threads(provider_session_id, provider_thread_id)
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_subagents_provider_thread_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx
    ON orchestration_v2_projection_subagents(provider_thread_id, thread_id)
  `;
});
