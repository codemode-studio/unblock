// Stand-in for T3 Code's apps/server/src/workspace/TaskFolders.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Task folders are not in this build: no project plans one and no path belongs to one, so there is none to restore.

import {
  linkOriginIsFenced,
  type OrchestrationV2LinkOrigin,
  type ProjectId,
  type TaskFolder,
  type TaskFolderError,
} from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

interface TaskFolderCheckout {
  readonly worktreePath: string;
  readonly repositoryPath: string;
}

export type ProjectCommands = "permitted" | "request-not-permitted" | "agent-below-full-access";

export type ProjectCommandsNow = ProjectCommands | Effect.Effect<ProjectCommands>;

export class TaskFolders extends Context.Service<
  TaskFolders,
  {
    readonly plan: (input: {
      readonly projectId: ProjectId;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
    }) => Effect.Effect<null, TaskFolderError>;
    readonly find: (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError>;
    readonly restore: <E>(input: {
      readonly taskFolder: TaskFolder;
      readonly projectCommands: ProjectCommandsNow;
      readonly branch: string;
      readonly recreate: (checkout: TaskFolderCheckout) => Effect.Effect<void, E>;
    }) => Effect.Effect<void, TaskFolderError | E>;
  }
>()("ade/workspace/TaskFolders") {}

export const projectCommandsForLink = (
  origin: OrchestrationV2LinkOrigin | undefined,
): ProjectCommands =>
  origin === undefined || !linkOriginIsFenced(origin) ? "permitted" : "request-not-permitted";

export const layer = Layer.succeed(TaskFolders, {
  plan: () => Effect.succeed(null),
  find: () => Effect.succeed(null),
  restore: () => Effect.void,
});
