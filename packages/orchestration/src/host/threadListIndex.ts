import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** A thread's payload field, as `threads.list` reads it and its index stores it. */
export const listedField = (path: string, table = "t.") =>
  `CASE WHEN json_valid(${table}payload_json) THEN json_extract(${table}payload_json, '${path}') END`;

/** The default list's condition: no run's step. Only a query that states it can use the index. */
export const notAStep = (table = "t.") =>
  `${listedField("$.lineage.workflowStep", table)} IS NOT 1`;

/**
 * Covers `threads.list`'s default page and count, which upstream's active shell index of migration
 * 98 cannot: it lacks whether a thread is a step. Partial on `notAStep`, so the sidebar's queries,
 * which never state it, keep upstream's index. Beside upstream's numbered migrations so theirs
 * keep porting one to one.
 */
export const ensureThreadListIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS unblock_projection_threads_list_idx`;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS unblock_projection_threads_listed_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      ${listedField("$.settledOverride", "")},
      ${listedField("$.settledAt", "")}
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL AND ${notAStep("")}
  `);
});
