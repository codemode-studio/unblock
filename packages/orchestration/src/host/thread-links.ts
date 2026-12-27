import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { listedField, listedOnItsOwn } from "./thread-list-index.ts";

export interface Item {
  readonly id: string;
  readonly kind: "pull_request" | "issue";
  readonly url: string;
}

const page = (url: string) =>
  `lower(rtrim(substr(${url}, 1, min(instr(${url} || '?', '?'), instr(${url} || '#', '#')) - 1), '/'))`;

/** The most recently updated active thread for each linked issue or pull request. */
export const linkedThreads = (items: ReadonlyArray<Item>, projectId?: string) =>
  Effect.gen(function* () {
    const result = new Map<string, string>();
    if (items.length === 0) return result;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly thread_id: string }>`
      WITH wanted AS MATERIALIZED (
        SELECT value ->> '$.id' AS id, value ->> '$.kind' AS kind,
          ${sql.literal(page("(value ->> '$.url')"))} AS page
        FROM json_each(${JSON.stringify(items, ["id", "kind", "url"])})
      ), active AS MATERIALIZED (
        SELECT t.thread_id, t.updated_at,
          ${sql.literal(listedField("$.issues"))} AS issues,
          ${sql.literal(listedField("$.pullRequests"))} AS pulls,
          ${sql.literal(listedField("$.branchPullRequest.url"))} AS branch
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND ${sql.literal(listedOnItsOwn())}
          AND ${sql.literal(listedField("$.settledOverride"))} IS NOT 'settled'
          AND ${sql.literal(listedField("$.settledAt"))} IS NULL
          AND ${sql.literal(listedField("$.handoff.state"))} IS NOT 'departed'
          ${projectId === undefined ? sql`` : sql`AND t.project_id = ${projectId}`}
      ), links(thread_id, updated_at, kind, url) AS (
        SELECT thread_id, updated_at, 'issue', link.value ->> '$.url'
        FROM active JOIN json_each(issues) link
        UNION ALL
        SELECT thread_id, updated_at, 'pull_request', link.value ->> '$.url'
        FROM active JOIN json_each(pulls) link
        WHERE link.value ->> '$.source' IS NOT 'stack-dismissed'
        UNION ALL
        SELECT thread_id, updated_at, 'pull_request', branch
        FROM active WHERE branch IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM json_each(pulls) link
          WHERE link.value ->> '$.source' IS NOT 'stack-dismissed'
            OR ${sql.literal(page("(link.value ->> '$.url')"))} = ${sql.literal(page("branch"))}
        )
      ), ranked AS (
        SELECT wanted.id, links.thread_id,
          row_number() OVER (PARTITION BY wanted.id ORDER BY updated_at DESC, thread_id DESC) AS rank
        FROM links CROSS JOIN wanted
        WHERE links.kind = wanted.kind AND ${sql.literal(page("links.url"))} = wanted.page
      )
      SELECT id, thread_id FROM ranked WHERE rank = 1
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) result.set(row.id, row.thread_id);
    return result;
  });
