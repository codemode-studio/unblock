// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/107_DeferredSlashCommandIndex.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The turn-start read now matches every slash command; a partial index is only used when its
  // predicate spells the read's condition, so rebuild the one migration 100 made.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_messages_deferred_command_idx`;
  yield* sql.unsafe(`
    CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION}
  `);
});
