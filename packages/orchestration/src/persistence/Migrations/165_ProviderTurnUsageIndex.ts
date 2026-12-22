// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/165_ProviderTurnUsageIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Idle compaction's latest-usage read for one provider thread is a single seek, not a sort of
 * the whole history. The expression must match `ProjectionStore`'s latest-usage ORDER BY.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_usage_idx
    ON orchestration_v2_projection_provider_turns(
      provider_thread_id,
      (CASE
        WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
        ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
      END) DESC,
      ordinal
    )
    WHERE json_extract(payload_json, '$.tokenUsage') IS NOT NULL
  `;
});
