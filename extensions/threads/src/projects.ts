import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Folders from "@unblock/extension-git/folders";
import * as Store from "@unblock/extension-projects/store";
import * as ProjectRecords from "@unblock/orchestration/host/project-records";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as EventSink from "@unblock/orchestration/orchestration/EventSink";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import {
  isUserProject,
  scratchProjectId,
} from "@unblock/orchestration/project/ManagedProjectFolders";
import type { ProjectId } from "@unblock/orchestration-contracts";
import * as ProjectFaviconResolver from "@unblock/orchestration/project/ProjectFaviconResolver";
import * as RepositoryIdentityResolver from "@unblock/orchestration/project/RepositoryIdentityResolver";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** How long a folder that does not answer, such as one on a lost network drive, holds up a list. */
const ICON_LIMIT = "2 seconds";

const refused = (error: { readonly message: string }) =>
  new Store.Refused({ message: error.message });

/**
 * Whether a project is the user's, given the folder this extension keeps its data in. A folder
 * another extension keeps its data in, such as a bot's memory, gets a project only for its threads.
 */
export const listedBeside = (folder: string) => {
  const own = NodeFS.realpathSync(folder);
  const others = NodePath.dirname(own);
  return (project: { readonly id: ProjectId; readonly workspaceRoot: string }) =>
    isUserProject(project) &&
    (!Folders.isWithin(project.workspaceRoot, others) ||
      Folders.isWithin(project.workspaceRoot, own));
};

/** Keeps the projects' records for the `projects` extension, in the orchestrator threads run on. */
export const register = Effect.fnUntraced(function* (
  folders: Folders.Keeper,
  isListed: ReturnType<typeof listedBeside>,
) {
  const context = yield* Effect.context<
    | ProjectStore.ProjectStoreV2
    | ThreadWorkspaces.ThreadWorkspaces
    | RepositoryIdentityResolver.RepositoryIdentityResolver
    | ProjectFaviconResolver.ProjectFaviconResolver
    | EventSink.EventSinkV2
    | OrchestrationEventStore.OrchestrationEventStore
    | SqlClient.SqlClient
  >();
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const icons = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  yield* ExtensionPoint.contribute(Store.point, {
    descriptor: { title: "Threads" },
    implementation: {
      list: projects.listShells().pipe(
        Effect.map((all) => all.filter(isListed)),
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
      threads: (projectId) =>
        ProjectRecords.threads(projectId).pipe(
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
      icon: (folder) =>
        icons.resolvePath(folder).pipe(
          Effect.timeout(ICON_LIMIT),
          Effect.map(
            (file) => file && NodePath.relative(folder, file).replaceAll(NodePath.sep, "/"),
          ),
          Effect.orElseSucceed(() => null),
        ),
      changed: Stream.unwrap(
        Effect.map(events.latestApplicationSequence, (afterSequence) =>
          events.streamProjectedApplicationEvents({
            afterSequence,
            project: ({ sequence }) => ({ sequence }),
            filter: (event) => "aggregateKind" in event && event.aggregateKind === "project",
          }),
        ),
      ).pipe(Stream.retry(Schedule.spaced("5 seconds")), Stream.orDie),
      folders,
    },
  });
});
