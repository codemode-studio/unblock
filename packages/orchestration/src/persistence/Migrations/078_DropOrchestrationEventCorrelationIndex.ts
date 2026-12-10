// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/078_DropOrchestrationEventCorrelationIndex.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // No query filters events by correlation_id, so this index only adds write
  // and storage cost. The column and its values stay.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_correlation_id`;
});
