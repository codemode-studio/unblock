import { ThreadId } from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { listedField } from "./thread-list-index.ts";

const groupId = listedField("$.group.id");
const kept = `t.deleted_at IS NULL AND t.archived_at IS NULL AND ${listedField("$.handoff.state")} IS NOT 'departed'`;

/**
 * The threads in a group, most recently updated first, with the name each carries for it. A
 * thread that moved to another machine is in no group here.
 */
export const members = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly name: string;
      readonly snoozed_until: string | null;
      readonly settled: number;
    }>`
      SELECT t.thread_id,
        ${sql.literal(listedField("$.group.name"))} AS name,
        ${sql.literal(listedField("$.snoozedUntil"))} AS snoozed_until,
        (${sql.literal(listedField("$.settledAt"))} IS NOT NULL
          OR ${sql.literal(listedField("$.settledOverride"))} IS 'settled') AS settled
      FROM orchestration_v2_projection_threads t
      WHERE ${sql.literal(kept)} AND ${sql.literal(groupId)} = ${id}
      ORDER BY t.updated_at DESC, t.thread_id DESC
    `.pipe(NodeSqliteClient.readOnly);
    return rows.map((row) => ({
      threadId: ThreadId.make(row.thread_id),
      name: row.name,
      snoozedUntil: row.snoozed_until,
      settled: row.settled === 1,
    }));
  });

/** How many groups have a thread in them. */
export const count = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly groups: number }>`
    SELECT COUNT(DISTINCT ${sql.literal(groupId)}) AS groups
    FROM orchestration_v2_projection_threads t
    WHERE ${sql.literal(kept)}
  `.pipe(NodeSqliteClient.readOnly);
  return row?.groups ?? 0;
});
