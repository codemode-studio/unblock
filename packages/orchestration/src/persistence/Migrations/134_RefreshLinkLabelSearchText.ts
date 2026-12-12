// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/134_RefreshLinkLabelSearchText.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { readableSearchText } from "../../orchestration-v2/messageSearchIndex.ts";

// Link labels now read with every escape decoded, so messages stored before keep
// search_text (and their index entries) that hide names like `posts.$postId.tsx`.
// Only settled messages holding a link can read differently; the update trigger
// re-indexes each row whose search_text changes.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pageSize = 500;
  let afterMessageId = "";
  while (true) {
    const rows = yield* sql<{
      readonly message_id: string;
      readonly text: string;
      readonly search_text: string | null;
    }>`
      SELECT message_id, json_extract(payload_json, '$.text') AS text, search_text
      FROM orchestration_v2_projection_messages
      WHERE message_id > ${afterMessageId}
        AND streaming = 0
        AND payload_json LIKE '%](%'
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY message_id
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const searchText = readableSearchText(row.text);
      if (searchText === row.search_text) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET search_text = ${searchText}
        WHERE message_id = ${row.message_id}
      `;
    }
    if (rows.length < pageSize) break;
    afterMessageId = rows.at(-1)!.message_id;
  }
});
