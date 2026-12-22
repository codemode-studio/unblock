// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/166_PendingMergeBackTransferIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Purging reads pending merge-backs inside a UNION that merges in source_thread_id order; leading
 * with source_thread_id lets that read stay on this small partial index instead of every transfer.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_pending_merge_back_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
    WHERE type = 'merge_back' AND status = 'pending'
  `;
});
