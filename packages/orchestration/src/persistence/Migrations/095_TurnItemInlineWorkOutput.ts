// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/095_TurnItemInlineWorkOutput.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Thread windows read this flag for every row; scanning payloads on each read
  // dominated thread open. Keep the predicate in step with ProjectionStore.
  yield* sql`
    ALTER TABLE orchestration_v2_projection_turn_items
    ADD COLUMN inline_work_output INTEGER NOT NULL DEFAULT 0
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE type = 'dynamic_tool' AND (
      payload_json LIKE '%htmlRender%' OR payload_json LIKE '%unblockMcpApp%'
      OR payload_json LIKE '%"viewedImagePath"%'
      OR payload_json LIKE '%"toolName":"%delegate_task"%'
      OR payload_json LIKE '%"toolName":"%send_to_user"%'
      OR payload_json LIKE '%sentMessage%')
  `;
});
