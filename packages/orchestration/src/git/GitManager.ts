// Stand-in for T3 Code's apps/server/src/git/GitManager.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Worktrees only: creation in the worktrees folder the settings name, without the copy-on-write cache or a
// code host to tell the base branch to. Submodules follow the settings' worktreeSubmodules alone, never a
// project's unblock.json, and stay empty when it is unset. Status, commits, pushes and pull requests are not in this build.

import {
  GitManagerError,
  type GitCommandError,
  type GitManagerServiceError,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusResult,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export interface GitLocalStatusOptions {
  readonly includeBranchChanges?: boolean;
}

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
  }
>()("un/git/GitManager") {}

const noStatus = (operation: string, cwd: string) =>
  Effect.fail(
    new GitManagerError({
      operation,
      cwd,
      detail: "Repository status is not available in this build.",
    }),
  );

export const layer = Layer.effect(
  GitManager,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const settings = yield* ServerSettings.ServerSettingsService;
    const worktreesDirectory = settings.getSettings.pipe(
      Effect.map((current) => current.worktreesDirectory),
      Effect.orElseSucceed(() => ""),
    );
    const submodules = settings.getSettings.pipe(
      Effect.map((current) => current.worktreeSubmodules ?? "none"),
      Effect.orElseSucceed(() => "none" as const),
    );
    return GitManager.of({
      createWorktree: Effect.fn("GitManager.createWorktree")(function* (input, options) {
        return yield* git.createWorktree(input, {
          worktreesDirectory: yield* worktreesDirectory,
          ...options,
          fastCheckout: false,
          submodules: options?.submodules ?? (yield* submodules),
        });
      }),
      updateWorktreeSubmodules: Effect.fn("GitManager.updateWorktreeSubmodules")(function* (input) {
        yield* git.updateWorktreeSubmodules(input.worktreePath, {
          submodules: yield* submodules,
        });
      }),
      status: (input) => noStatus("GitManager.status", input.cwd),
      localStatus: (input) => noStatus("GitManager.localStatus", input.cwd),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
    });
  }),
);
