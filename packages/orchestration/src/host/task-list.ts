import {
  canStopNativeSubagent,
  isOrchestrationV2WorkActive,
  NodeId,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentJson,
  RunId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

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
  "threadId",
  "runId",
  "parentNodeId",
  "childThreadId",
  "remoteChild",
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
const storedFields = [...listedFields, "nativeTaskRef"] as const;

/** A subagent as a list shows it, with only the start of its prompt, progress and result. */
export const ListedSubagent = OrchestrationV2Subagent.mapFields(Struct.pick(listedFields)).pipe(
  Schema.fieldsAssign({
    stoppable: Schema.Boolean.annotate({
      description: "Whether threads.stopBackground can end it now, by its id.",
    }),
    undone: Schema.optionalKey(Schema.Literal(true)).annotate({
      description: "Set once the turn that started it was rewound.",
    }),
  }),
);
export type ListedSubagent = typeof ListedSubagent.Type;

/** Whether a subagent can end alone, leaving the thread that started it at work. */
export const endsAlone = (
  subagent: Pick<
    OrchestrationV2Subagent,
    "origin" | "childThreadId" | "remoteChild" | "driver" | "runId" | "nativeTaskRef"
  >,
) =>
  subagent.origin === "app_owned"
    ? subagent.childThreadId !== null || subagent.remoteChild !== undefined
    : canStopNativeSubagent(subagent);

export const listed = (
  subagent: Pick<OrchestrationV2Subagent, (typeof storedFields)[number]>,
): ListedSubagent => ({
  ...Struct.pick(subagent, listedFields),
  prompt: subagent.prompt.slice(0, PREVIEW_CHARS),
  ...(subagent.progress !== undefined && { progress: subagent.progress.slice(0, PREVIEW_CHARS) }),
  result: subagent.result?.slice(0, PREVIEW_CHARS) ?? null,
  stoppable: isOrchestrationV2WorkActive(subagent.status) && endsAlone(subagent),
});

const decodeStored = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      subagent: Schema.fromJsonString(
        OrchestrationV2SubagentJson.mapFields(Struct.pick(storedFields)),
      ),
      undone: Schema.BooleanFromBit,
      total: Schema.Number,
    }),
  ),
);

const read = Effect.fnUntraced(function* (where: Fragment, order: Fragment, limit: number) {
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
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS runs
        WHERE runs.run_id = orchestration_v2_projection_subagents.run_id
          AND runs.status = 'rolled_back'
      ) AS undone,
      COUNT(*) OVER () AS total
    FROM orchestration_v2_projection_subagents
    WHERE ${where} AND json_valid(payload_json)
    ORDER BY ${order}
    LIMIT ${limit}
  `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeStored));
  return {
    subagents: rows.map(({ subagent, undone }) => ({
      ...listed(subagent),
      ...(undone && { undone }),
    })),
    total: rows[0]?.total ?? 0,
  };
});

const newestFirst = (sql: SqlClient.SqlClient) => sql`updated_at DESC, subagent_id DESC`;

/** Every subagent a thread started, its provider's own too, last changed first. */
export const subagentsOf = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    read(
      sql`(
        thread_id = ${threadId} OR parent_node_id IN (
          SELECT subagent_id FROM orchestration_v2_projection_subagents
          WHERE child_thread_id = ${threadId}
        )
      )`,
      newestFirst(sql),
      SUBAGENTS_MOST,
    ),
  );

const decodeFamily = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: NodeId, childThreadId: Schema.NullOr(ThreadId) })),
);

/**
 * The subagents under a thread at any depth, and the one the thread itself works as: the ids of
 * them all, and the subagents, at work first and then last changed first. A provider's own names
 * its starter as its parent node, whichever thread it is stored in.
 */
export const familyOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const members = yield* sql`
      WITH RECURSIVE family(id, childThreadId) AS (
        SELECT subagent_id, child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} OR child_thread_id = ${threadId}
        UNION
        SELECT subagents.subagent_id, subagents.child_thread_id
        FROM family
        CROSS JOIN orchestration_v2_projection_subagents AS subagents
          ON subagents.thread_id = family.childThreadId OR subagents.parent_node_id = family.id
      )
      SELECT id, childThreadId FROM family
    `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeFamily));
    const { subagents } = yield* read(
      sql`subagent_id IN ${sql.in(members.map(({ id }) => id))}`,
      sql`
        child_thread_id IS ${threadId} DESC,
        status IN ('pending', 'running', 'waiting') DESC,
        ${newestFirst(sql)}
      `,
      SUBAGENTS_MOST,
    );
    return { members, subagents };
  });

/** The subagents a turn started, among `ids`. */
export const subagentsOfRun = (runId: RunId, ids: Iterable<NodeId>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    read(
      sql`run_id = ${runId} AND subagent_id IN ${sql.in([...ids])}`,
      newestFirst(sql),
      SUBAGENTS_MOST,
    ),
  );
