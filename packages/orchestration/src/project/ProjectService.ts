// Stand-in for T3 Code's apps/server/src/project/ProjectService.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Reads projects from the projection store; the rest of upstream's project service is not in this build.

import { ProjectId, type Project } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

export class ProjectOperationError extends Schema.TaggedError<ProjectOperationError>()(
  "ProjectOperationError",
  {
    operation: Schema.Literals(["read-project"]),
    projectId: Schema.optional(ProjectId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
  }
>()("un/project/ProjectService") {}

const toProject = (row: ProjectStore.ProjectRow): Project => ({
  id: row.projectId,
  title: row.title,
  workspaceRoot: row.workspaceRoot,
  repositoryIdentity: null,
  faviconPath: row.faviconPath ?? null,
  defaultModelSelection: row.defaultModelSelection,
  defaultThreadEnvMode: row.defaultThreadEnvMode,
  autoPull: row.autoPull,
  projectIcon: row.projectIcon,
  scripts: row.scripts,
  trackedFolders: row.trackedFolders,
  pinnedAt: row.pinnedAt,
  archivedAt: row.archivedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  deletedAt: row.deletedAt,
});

export const layer = Layer.effect(
  ProjectService,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    return {
      getById: (projectId, options) =>
        projects.get(projectId, options).pipe(
          Effect.map(Option.map(toProject)),
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
          ),
        ),
    };
  }),
);
