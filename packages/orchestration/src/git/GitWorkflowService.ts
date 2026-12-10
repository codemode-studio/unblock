// Stand-in for T3 Code's apps/server/src/git/GitWorkflowService.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Git workflows (worktrees, commits, pushes) are not in this build; creating a worktree fails as unavailable.

import {
  GitCommandError,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
} from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: { readonly refreshIndexBeforeReturning?: boolean },
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, GitCommandError>;
  }
>()("ade/git/GitWorkflowService") {}

export const layer = Layer.succeed(GitWorkflowService, {
  createWorktree: (input) =>
    Effect.fail(
      new GitCommandError({
        operation: "GitWorkflowService.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: "Worktrees are not available in this build.",
      }),
    ),
  pruneWorktrees: () => Effect.void,
  listLocalBranchNames: () => Effect.succeed([]),
  updateWorktreeSubmodules: () => Effect.void,
});
