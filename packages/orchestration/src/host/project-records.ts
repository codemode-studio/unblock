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
  readonly archived?: boolean;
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
      const threads = yield* threadCount(projectId);
      if (threads > 0) {
        return yield* refused(
          `The project has ${threads} thread${threads === 1 ? "" : "s"}. Delete ${threads === 1 ? "it" : "them"} with threads.delete first; the project's folder is never touched.`,
        );
      }
      yield* commit({ type: "project.delete", commandId: commandId(), projectId });
    }),
  );
