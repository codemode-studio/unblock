import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const payload = (path: string) =>
  `CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '${path}') END`;

interface Row {
  readonly folder: string;
}

const distinct = (rows: ReadonlyArray<Row>) => [...new Set(rows.map((row) => row.folder))];

/** The folder a thread works in, its worktree or its project's root, read without decoding the thread. */
export const ofThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`
      SELECT COALESCE(${sql.literal(payload("$.worktreePath"))}, p.workspace_root) AS folder
      FROM orchestration_v2_projection_threads t
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL AND t.thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    return distinct(rows);
  });

/** The folders of the threads a link started that are still its own, not adopted here. */
export const ofLink = (link: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`
      SELECT COALESCE(${sql.literal(payload("$.worktreePath"))}, p.workspace_root) AS folder
      FROM orchestration_v2_projection_threads t
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL
        AND ${sql.literal(payload("$.linkOrigin.sessionId"))} = ${link}
        AND COALESCE(${sql.literal(payload("$.linkOrigin.adopted"))}, 0) = 0
    `.pipe(NodeSqliteClient.readOnly);
    return distinct(rows);
  });
