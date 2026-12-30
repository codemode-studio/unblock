import {
  type OrchestrationV2ThreadShell,
  ThreadId,
  type ThreadIssueKey,
  type ThreadPullRequestKey,
} from "@unblock/orchestration-contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import { listedField as field, listedOnItsOwn } from "./thread-list-index.ts";

/** A place in the list: the last thread a page held. */
export interface ThreadListPosition {
  readonly updatedAt: string;
  readonly threadId: ThreadId;
}

export interface ThreadListPage {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly more: boolean;
  readonly total: number;
}

/**
 * One page of the active threads, settled or not, most recently updated first, then by id from
 * last to first as SQLite compares text. The order and filters run in SQL over the active shell
 * index of migration 98, whose expressions `field` repeats, and only the page's threads are read.
 */
export const listThreadPage = Effect.fn("listThreadPage")(function* (input: {
  /** Settled threads or the others; both when left out. */
  readonly settled?: boolean | undefined;
  readonly after: ThreadListPosition | undefined;
  readonly limit: number;
  /**
   * Only steps: of every run, of this extension's runs, or of one run; without it, no run's steps
   * and no side chats.
   */
  readonly owner?: {
    readonly extension?: string | undefined;
    readonly reference?: string | undefined;
  };
  /** Only threads with a request pending a person's answer, steps and side chats included. */
  readonly waitingForPerson?: boolean;
  /** Only the forks made of this thread. */
  readonly forksOf?: ThreadId;
  /** Only the side chats of this thread, or of every thread. */
  readonly sideChatsOf?: ThreadId | "any";
  /** Only threads this issue is linked to. */
  readonly issue?: ThreadIssueKey;
  /** Only threads this pull request is linked to. */
  readonly pullRequest?: ThreadPullRequestKey;
  /** Only the threads in the group with this id. */
  readonly group?: string;
  /** Only threads with this tag, spelled exactly. */
  readonly tag?: string;
  /**
   * For a caller from a link below full access: a thread that reads code hosts as no account is not
   * found by its issues or pull requests.
   */
  readonly overLimitedLink?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settledOverride = sql.literal(field("$.settledOverride"));
  const settledAt = sql.literal(field("$.settledAt"));
  const workflowStep = sql.literal(field("$.lineage.workflowStep"));
  const sideChat = sql.literal(field("$.lineage.sideChat"));
  const parentThreadId = sql.literal(field("$.lineage.parentThreadId"));
  const owned =
    input.owner === undefined
      ? input.waitingForPerson === true || input.sideChatsOf !== undefined
        ? sql``
        : sql` AND ${sql.literal(listedOnItsOwn())}`
      : sql` AND ${workflowStep} IS 1${
          input.owner.extension === undefined
            ? sql``
            : sql` AND ${sql.literal(field("$.workflowRun.workflow"))} = ${input.owner.extension}`
        }${
          input.owner.reference === undefined
            ? sql``
            : sql` AND ${sql.literal(field("$.workflowRun.runId"))} = ${input.owner.reference}`
        }`;
  const waiting =
    input.waitingForPerson === true
      ? sql` AND (EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests request
          WHERE request.thread_id = t.thread_id AND request.status = 'pending'
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs run
          JOIN orchestration_v2_projection_turn_items secret
            ON secret.thread_id = run.thread_id AND secret.run_id = run.run_id
          WHERE run.thread_id = t.thread_id
            AND run.status IN ('preparing', 'starting', 'running', 'waiting')
            AND secret.type = 'secret_request' AND secret.status = 'waiting'
        ))`
      : sql``;
  const forks =
    input.forksOf === undefined
      ? sql``
      : sql` AND ${parentThreadId} = ${input.forksOf} AND ${sql.literal(
          field("$.lineage.relationshipToParent"),
        )} = 'fork' AND ${sideChat} IS NOT 1`;
  const sideChats =
    input.sideChatsOf === undefined
      ? sql``
      : sql` AND ${sideChat} IS 1${
          input.sideChatsOf === "any" ? sql`` : sql` AND ${parentThreadId} = ${input.sideChatsOf}`
        }`;
  const linked =
    input.issue === undefined
      ? sql``
      : sql` AND EXISTS (
          SELECT 1 FROM json_each(
            CASE WHEN json_valid(t.payload_json) THEN t.payload_json END, '$.issues'
          ) link
          WHERE json_extract(link.value, '$.key') = ${input.issue.key.trim()}
            AND json_extract(link.value, '$.tracker') = ${input.issue.tracker}
            AND lower(json_extract(link.value, '$.host')) = ${input.issue.host.trim().toLowerCase()}
            AND lower(json_extract(link.value, '$.scope')) = ${input.issue.scope.trim().toLowerCase()}
        )`;
  const pullRequest =
    input.pullRequest === undefined
      ? sql``
      : sql` AND EXISTS (
          SELECT 1 FROM json_each(
            CASE WHEN json_valid(t.payload_json) THEN t.payload_json END, '$.pullRequests'
          ) link
          WHERE json_extract(link.value, '$.number') = ${input.pullRequest.number}
            AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
            AND lower(json_extract(link.value, '$.host')) = ${input.pullRequest.host.trim().toLowerCase()}
            AND lower(json_extract(link.value, '$.repository')) = ${input.pullRequest.repository.trim().toLowerCase()}
        )`;
  const readable =
    input.overLimitedLink === true && (input.issue ?? input.pullRequest) !== undefined
      ? sql` AND (${sql.literal(field("$.linkOrigin"))} IS NULL
          OR ${sql.literal(field("$.linkOrigin.access"))} IS 'full-access'
          OR ${sql.literal(field("$.linkOrigin.adopted"))} IS 1)`
      : sql``;
  const grouped =
    input.group === undefined
      ? sql``
      : sql` AND ${sql.literal(field("$.group.id"))} = ${input.group}`;
  const tagged =
    input.tag === undefined
      ? sql``
      : sql` AND EXISTS (
          SELECT 1 FROM json_each(
            CASE WHEN json_valid(t.payload_json) THEN t.payload_json END, '$.tags'
          ) tag
          WHERE tag.value = ${input.tag}
        )`;
  const listed = sql`t.deleted_at IS NULL AND t.archived_at IS NULL${
    input.settled === undefined
      ? sql``
      : input.settled
        ? sql` AND (${settledOverride} IS 'settled' OR ${settledAt} IS NOT NULL)`
        : sql` AND ${settledOverride} IS NOT 'settled' AND ${settledAt} IS NULL`
  }${owned}${waiting}${forks}${sideChats}${linked}${pullRequest}${readable}${grouped}${tagged}`;
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT t.thread_id FROM orchestration_v2_projection_threads t
    WHERE ${listed}${
      input.after === undefined
        ? sql``
        : sql` AND (t.updated_at, t.thread_id) < (${input.after.updatedAt}, ${input.after.threadId})`
    }
    ORDER BY t.updated_at DESC, t.thread_id DESC
    LIMIT ${input.limit + 1}
  `;
  const counted = yield* sql<{ readonly total: number }>`
    SELECT COUNT(*) AS total FROM orchestration_v2_projection_threads t
    WHERE ${listed} AND t.updated_at > ''
  `;
  const threadIds = rows.slice(0, input.limit).map((row) => ThreadId.make(row.thread_id));
  const shells =
    threadIds.length === 0
      ? []
      : (yield* projections.getShellSnapshot({ location: "active", threadIds })).threads;
  const byId = new Map(shells.map((shell) => [shell.id, shell] as const));
  return {
    threads: threadIds.flatMap((threadId) => byId.get(threadId) ?? []),
    more: rows.length > input.limit,
    total: counted[0]?.total ?? 0,
  } satisfies ThreadListPage;
});
