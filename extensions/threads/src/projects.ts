import type * as Folders from "@unblock/extension-git/folders";
import * as Store from "@unblock/extension-projects/store";
import * as ProjectRecords from "@unblock/orchestration/host/project-records";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as EventSink from "@unblock/orchestration/orchestration/EventSink";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import {
  isUserProject,
  scratchProjectId,
} from "@unblock/orchestration/project/ManagedProjectFolders";
import * as RepositoryIdentityResolver from "@unblock/orchestration/project/RepositoryIdentityResolver";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

const refused = (error: { readonly message: string }) =>
  new Store.Refused({ message: error.message });

/** Keeps the projects' records for the `projects` extension, in the orchestrator threads run on. */
export const register = Effect.fnUntraced(function* (folders: Folders.Keeper) {
  const context = yield* Effect.context<
    | ProjectStore.ProjectStoreV2
    | ThreadWorkspaces.ThreadWorkspaces
    | RepositoryIdentityResolver.RepositoryIdentityResolver
    | EventSink.EventSinkV2
    | SqlClient.SqlClient
  >();
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  yield* ExtensionPoint.contribute(Store.point, {
    descriptor: { title: "Threads" },
    implementation: {
      list: projects.listShells().pipe(
        Effect.map((all) => all.filter(isUserProject)),
        Effect.mapError(refused),
      ),
      get: (projectId) =>
        projects
          .getShell(projectId)
          .pipe(
            Effect.map(Option.filter(isUserProject)),
            Effect.map(Option.getOrUndefined),
            Effect.mapError(refused),
          ),
      add: (folder) => workspaces.ensureProject(folder).pipe(Effect.mapError(refused)),
      usage: (projectId) =>
        ProjectRecords.usage(projectId).pipe(
          Effect.mapError(refused),
          Effect.provideContext(context),
        ),
      update: (projectId, changes) =>
        projectId === scratchProjectId
          ? Effect.fail(new Store.Refused({ message: `There is no project ${projectId}.` }))
          : ProjectRecords.update(projectId, changes).pipe(
              Effect.mapError(refused),
              Effect.provideContext(context),
            ),
      remove: (projectId) =>
        ProjectRecords.remove(projectId).pipe(
          Effect.mapError(refused),
          Effect.provideContext(context),
        ),
      identity: (folder) => identities.resolve(folder).pipe(Effect.orElseSucceed(() => null)),
      folders,
    },
  });
});
