import { type ThreadId, TurnItemId } from "@unblock/orchestration-contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { encodeThreadHistoryCursor } from "../orchestration-v2/threadHistoryPaging.ts";

/** Where a find hit sits in the thread's timeline, and a history cursor whose page ends with it. */
export interface FindPosition {
  readonly position: number;
  readonly historyCursor: string;
}

/**
 * The timeline position of each entry a find named, by its message id or turn item id, in the
 * thread or the threads it was forked from. Each item is found through the turn items' primary key
 * or migration 94's message index, then placed by the projection's timeline.
 */
export const findPositions = Effect.fn("findPositions")(function* (input: {
  readonly threadId: ThreadId;
  readonly snapshotSequence: number;
  readonly entryIds: ReadonlyArray<string>;
}) {
  const positions = new Map<string, FindPosition>();
  if (input.entryIds.length === 0) return positions;
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const entries = JSON.stringify(input.entryIds);
  const rows = yield* sql<{ readonly entry_id: string; readonly turn_item_id: string }>`
    WITH RECURSIVE sources(thread_id) AS (
      SELECT ${input.threadId}
      UNION
      SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
      FROM orchestration_v2_projection_threads t
      JOIN sources s ON s.thread_id = t.thread_id
      WHERE json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
    )
    SELECT json_extract(item.payload_json, '$.messageId') AS entry_id, item.turn_item_id
    FROM sources
    JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = sources.thread_id
    WHERE item.type IN ('user_message', 'assistant_message')
      AND json_valid(item.payload_json)
      AND json_extract(item.payload_json, '$.messageId') IN (SELECT value FROM json_each(${entries}))
    UNION ALL
    SELECT item.turn_item_id AS entry_id, item.turn_item_id
    FROM sources
    JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = sources.thread_id
    WHERE item.turn_item_id IN (SELECT value FROM json_each(${entries}))
  `;
  for (const row of rows) {
    if (positions.has(row.entry_id)) continue;
    const page = yield* projections.getTimelinePage(input.threadId, {
      itemId: TurnItemId.make(row.turn_item_id),
      limit: 1,
      view: "activity",
    });
    const found = page.items[0];
    if (found === undefined) continue;
    positions.set(row.entry_id, {
      position: found.position,
      historyCursor: encodeThreadHistoryCursor({
        snapshotSequence: input.snapshotSequence,
        sourceThreadId: found.sourceThreadId,
        sourceItemId: found.sourceItemId,
        position: found.item.ordinal,
        inclusive: true,
      }),
    });
  }
  return positions;
});
