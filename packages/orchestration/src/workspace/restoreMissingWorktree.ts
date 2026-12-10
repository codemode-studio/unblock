// Stand-in for T3 Code's apps/server/src/workspace/restoreMissingWorktree.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Worktrees are not in this build, so no thread has a missing worktree to recreate or set up.

import type {
  OrchestrationV2LinkOrigin,
  Project,
  ProjectId,
  ThreadId,
} from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
}

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

export const makeRestoreMissingWorktree = Effect.succeed(
  (_thread: WorktreeThread): Effect.Effect<RecreatedWorktree | undefined, WorktreeRecreateError> =>
    Effect.succeed(undefined),
);

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (thread: WorktreeThread) => Effect.Effect<void, WorktreeRecreateError>;
    readonly restoreLeased: (thread: WorktreeThread) => Effect.Effect<void, WorktreeRecreateError>;
    readonly markSetupPending: (worktreePath: string) => Effect.Effect<void>;
    readonly pendingSetup: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath">,
    ) => Effect.Effect<RecreatedWorktree | undefined>;
    readonly setupDone: (worktreePath: string) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly runSetupOnce: <A, E, R>(
      worktreePath: string,
      setup: Effect.Effect<A, E, R>,
      options: { readonly recreated: boolean },
    ) => Effect.Effect<A | undefined, E, R>;
  }
>()("ade/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

export const layerThreadWorktreeRestore = Layer.succeed(ThreadWorktreeRestore, {
  restore: () => Effect.void,
  restoreLeased: () => Effect.void,
  markSetupPending: () => Effect.void,
  pendingSetup: () => Effect.succeed(undefined),
  setupDone: () => Effect.void,
  runSetupOnce: (_worktreePath, setup) => setup,
});
