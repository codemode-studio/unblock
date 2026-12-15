import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { scratchProjectId } from "../project/ManagedProjectFolders.ts";

export interface WorkingFolder {
  readonly path: string;
  readonly kind: "project" | "worktree";
}

export interface RunningThread {
  readonly threadId: string;
  readonly title: string;
  readonly folder: string;
}

const worktreePath = (alias: string) =>
  `CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.worktreePath') END`;

/** Every project's root folder and every thread's worktree, read from two columns without decoding a thread. */
export const workingFolders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const worktree = sql.literal(worktreePath("t"));
  return yield* sql<WorkingFolder>`
    SELECT workspace_root AS path, 'project' AS kind
    FROM projection_projects
    WHERE deleted_at IS NULL AND project_id <> ${scratchProjectId}
    UNION
    SELECT ${worktree} AS path, 'worktree' AS kind
    FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL AND ${worktree} IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);
});

/** The threads with a run in progress, each with the folder it works in: its worktree, or its project's root. */
export const runningThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<RunningThread>`
    SELECT
      t.thread_id AS "threadId",
      t.title AS title,
      COALESCE(${sql.literal(worktreePath("t"))}, p.workspace_root) AS folder
    FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id = t.project_id
    WHERE t.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs r
        INDEXED BY orchestration_v2_projection_runs_thread_status_idx
      WHERE r.thread_id = t.thread_id
        AND r.status IN ('preparing', 'starting', 'running', 'waiting')
    )
  `.pipe(NodeSqliteClient.readOnly);
});
