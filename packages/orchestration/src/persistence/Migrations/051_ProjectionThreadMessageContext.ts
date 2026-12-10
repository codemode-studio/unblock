// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/051_ProjectionThreadMessageContext.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_thread_messages)
  `;

  if (!columns.some((column) => column.name === "context_json")) {
    yield* sql`
      ALTER TABLE projection_thread_messages
      ADD COLUMN context_json TEXT
    `;
  }
});
