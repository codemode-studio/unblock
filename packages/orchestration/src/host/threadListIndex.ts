import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** A thread's payload field, as `threads.list` reads it and its index stores it. */
export const listedField = (path: string, table = "t.") =>
  `CASE WHEN json_valid(${table}payload_json) THEN json_extract(${table}payload_json, '${path}') END`;

const LISTED = ["$.settledOverride", "$.settledAt", "$.lineage.workflowStep"];

/**
 * Covers `threads.list`'s default page and count, which upstream's active shell index of migration
 * 98 does not: it lacks whether a thread is a step. Ours, beside upstream's numbered migrations so
 * theirs keep porting one to one.
 */
export const ensureThreadListIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS unblock_projection_threads_list_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      ${LISTED.map((path) => listedField(path, "")).join(",\n      ")}
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `);
});
