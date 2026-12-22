// Stand-in for T3 Code's apps/server/src/workspace/WorkspaceFolders.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Tracked folders are not in this build: a thread reaches only its own cwd, with no submodules.

import type {
  ProjectId,
  ProjectTrackedFolder,
  WorkspaceFoldersError,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface ThreadFolder {
  readonly name: string;
  readonly path: string;
  readonly isGitRepository: boolean;
  readonly repositoryPath?: string;
}

export interface ThreadWorkspace {
  readonly folders: ReadonlyArray<ThreadFolder>;
  readonly extraRoots: ReadonlyArray<string>;
}

export class WorkspaceFolders extends Context.Service<
  WorkspaceFolders,
  {
    readonly forThread: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
    }) => Effect.Effect<ThreadWorkspace, WorkspaceFoldersError>;
    readonly submodules: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly folders: ReadonlyArray<ThreadFolder>;
    }) => Effect.Effect<ReadonlyArray<ThreadFolder>, WorkspaceFoldersError>;
  }
>()("un/workspace/WorkspaceFolders") {}

export const parseGitmodulesPaths = (_text: string): ReadonlyArray<string> => [];

export const projectFolders = (_project: {
  readonly workspaceRoot: string;
}): Effect.Effect<ReadonlyArray<ProjectTrackedFolder>> => Effect.succeed([]);

export const layer = Layer.succeed(WorkspaceFolders, {
  forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
  submodules: () => Effect.succeed([]),
});
