// Changes to a project's record through upstream's project commands, as upstream's
// apps/server/src/project/ProjectService.ts dispatches `project.meta.update` and `project.delete`.

import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  EventId,
  type ModelSelection,
  type ProjectIconOverride,
  type ProjectId,
  type ProjectScript,
  type ProjectTrackedFolder,
  type ThreadEnvMode,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration/EventSink.ts";
import { type ProjectCommand, planProjectCommand } from "../orchestration/ProjectCommands.ts";
import * as ProjectStore from "../orchestration/ProjectStore.ts";

export class ProjectRecordRefused extends Schema.TaggedError<ProjectRecordRefused>()(
  "ProjectRecordRefused",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface ProjectChanges {
  readonly title?: string;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly pinned?: boolean;
}

const refused = (message: string, cause?: unknown) =>
  new ProjectRecordRefused({ message, ...(cause === undefined ? {} : { cause }) });

const commit = Effect.fnUntraced(function* (command: ProjectCommand) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const project = Option.getOrUndefined(
    yield* projects.get(command.projectId, { includeDeleted: true }),
  );
  const planned = planProjectCommand({
    command,
    state: { project, workspaceOwner: undefined },
    eventId: EventId.make(`event:${NodeCrypto.randomUUID()}`),
    now: yield* DateTime.now,
  });
  if (Result.isFailure(planned)) {
    return yield* refused(planned.failure.message, planned.failure);
  }
  yield* sink.commitProjectCommand({
    commandId: command.commandId,
    projectId: command.projectId,
    commandType: command.type,
    acceptedAt: yield* DateTime.now,
    event: planned.success,
  });
});

const commandId = () => CommandId.make(`command:project:${NodeCrypto.randomUUID()}`);

const explained = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  Effect.mapError(effect, (error) =>
    error instanceof ProjectRecordRefused
      ? error
      : refused(
          error instanceof Error ? error.message : "The project could not be changed.",
          error,
        ),
  );

/** Applies `changes` to the project's record; what is left out stays as it is. */
export const update = (projectId: ProjectId, changes: ProjectChanges) =>
  explained(commit({ type: "project.meta.update", commandId: commandId(), projectId, ...changes }));

/** The threads of a project that are not deleted, settled ones included. */
export const threadCount = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_threads
      WHERE project_id = ${projectId} AND deleted_at IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    return rows[0]?.count ?? 0;
  });

/** The threads of a project that are not deleted, without those deleted with their parent: its side chats and subagents. */
export const threads = (projectId: ProjectId) =>
  explained(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly threadId: string; readonly title: string }>`
        SELECT t.thread_id AS "threadId", json_extract(t.payload_json, '$.title') AS title
        FROM orchestration_v2_projection_threads t
        LEFT JOIN orchestration_v2_projection_threads parent
          ON parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
          AND parent.project_id = t.project_id
          AND parent.deleted_at IS NULL
          AND (json_extract(t.payload_json, '$.lineage.sideChat')
            OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent')
        WHERE t.project_id = ${projectId} AND t.deleted_at IS NULL AND parent.thread_id IS NULL
        ORDER BY t.thread_id
      `.pipe(NodeSqliteClient.readOnly);
      return rows.map(({ threadId, title }) => ({ threadId: ThreadId.make(threadId), title }));
    }),
  );

export const usage = (projectId: ProjectId) =>
  explained(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        readonly path: string;
        readonly branch: string | null;
        readonly threads: number;
      }>`
        SELECT COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS path,
               MAX(json_extract(t.payload_json, '$.branch')) AS branch, COUNT(*) AS threads
        FROM orchestration_v2_projection_threads t
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE t.project_id = ${projectId} AND t.deleted_at IS NULL
        GROUP BY path ORDER BY path
      `.pipe(NodeSqliteClient.readOnly);
      return {
        threadCount: rows.reduce((sum, row) => sum + row.threads, 0),
        checkouts: rows.map(({ path, branch }) => (branch ? { path, branch } : { path })),
      };
    }),
  );

/** Deletes the project's record, refused while any of its threads is kept. Its folder is never touched. */
export const remove = (projectId: ProjectId) =>
  explained(
    Effect.gen(function* () {
      const kept = yield* threadCount(projectId);
      if (kept > 0) {
        return yield* refused(
          `The project has ${kept} thread${kept === 1 ? "" : "s"}. Pass deleteThreads to projects.remove to delete ${kept === 1 ? "it" : "them"} too; the project's folder is never touched.`,
        );
      }
      yield* commit({ type: "project.delete", commandId: commandId(), projectId });
    }),
  );
