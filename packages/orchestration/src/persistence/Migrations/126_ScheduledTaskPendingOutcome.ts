// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/126_ScheduledTaskPendingOutcome.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The dispatched turn a scheduled run still waits on, so a restart can resume watching it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN pending_outcome_thread_id TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN pending_outcome_message_id TEXT`;
});
