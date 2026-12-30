import {
  NodeId,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentJson,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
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

const PREVIEW_CHARS = 280;
const SUBAGENTS_MOST = 200;

const listedFields = [
  "id",
  "childThreadId",
  "origin",
  "driver",
  "providerInstanceId",
  "title",
  "prompt",
  "model",
  "modelSelection",
  "executedModel",
  "status",
  "parked",
  "progress",
  "result",
  "startedAt",
  "completedAt",
  "updatedAt",
] as const;

/** A subagent as a list shows it, with only the start of its prompt, progress and result. */
export const ListedSubagent = OrchestrationV2Subagent.mapFields(Struct.pick(listedFields));

const decodeListed = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      subagent: Schema.fromJsonString(
        OrchestrationV2SubagentJson.mapFields(Struct.pick(listedFields)),
      ),
      total: Schema.Number,
    }),
  ),
);

/** Every subagent a thread started, its provider's own too, last changed first. */
export const subagentsOf = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const start = (field: string) =>
      sql`substr(json_extract(payload_json, ${field}), 1, ${PREVIEW_CHARS})`;
    const rows = yield* sql`
      SELECT
        json_replace(
          payload_json,
          '$.prompt', ${start("$.prompt")},
          '$.progress', ${start("$.progress")},
          '$.result', ${start("$.result")}
        ) AS subagent,
        COUNT(*) OVER () AS total
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${parentThreadId} AND json_valid(payload_json)
      ORDER BY updated_at DESC, subagent_id DESC
      LIMIT ${SUBAGENTS_MOST}
    `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeListed));
    return { subagents: rows.map(({ subagent }) => subagent), total: rows[0]?.total ?? 0 };
  });
