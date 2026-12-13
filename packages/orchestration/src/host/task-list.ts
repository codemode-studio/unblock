import { NodeId, OrchestrationV2Subagent, ThreadId } from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const Row = Schema.Struct({
  taskId: NodeId,
  childThreadId: ThreadId,
  title: Schema.NullOr(Schema.String),
  status: OrchestrationV2Subagent.fields.status,
  total: Schema.Number,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));

/**
 * The tasks a thread delegated, last changed first, at most `limit`, and how many there are,
 * read without the provider's own subagents or decoding a task.
 */
export const ofThread = (parentThreadId: ThreadId, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
      SELECT
        subagent_id AS taskId,
        child_thread_id AS childThreadId,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.title') END AS title,
        status,
        COUNT(*) OVER () AS total
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${parentThreadId}
        AND origin = 'app_owned' AND child_thread_id IS NOT NULL
      ORDER BY updated_at DESC, subagent_id DESC
      LIMIT ${limit}
    `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeRows));
    return {
      shown: rows.map(({ total: _, ...task }) => task),
      total: rows[0]?.total ?? 0,
    };
  });
