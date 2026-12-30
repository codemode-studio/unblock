// Stand-in for T3 Code's apps/server/src/git/GitManager.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Worktrees: creation in the worktrees folder the settings name, from the copy-on-write cache where the
// platform has one, without a code host to tell the base branch to. Submodules follow the settings'
// worktreeSubmodules alone, never a project's unblock.json, and stay empty when it is unset. Status
// follows upstream's local and remote reads and their one-second caches; a branch's pull request is what
// the host's PullRequestHost finds, and none without one, and no pull request is known to have been
// checked out by the user. The stacked action commits with the message it is given and pushes; it writes
// no message, makes no feature branch, opens no pull request and reports no progress. A failed commit
// says what Git and its hooks printed, which upstream reports as progress.

import * as NodeUtil from "node:util";

import {
  GitManagerError,
  type GitActionProgressEvent,
  GitCommandError,
  type GitManagerServiceError,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type OrchestrationV2LinkOrigin,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
} from "@unblock/orchestration-contracts";
import { mergeGitStatusParts } from "@unblock/orchestration-shared/git";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as PullRequestHost from "../host/pull-request-host.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "../vcs/GitVcsDriverCore.ts";
import type { WithLocalChanges } from "../workspace/workspaceLease.ts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly withLocalChanges?: WithLocalChanges;
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
  readonly beforeCheckout?: Effect.Effect<void, GitManagerServiceError>;
}

export interface GitLocalStatusOptions {
  readonly includeBranchChanges?: boolean;
}

export interface GitRemoteStatusOptions extends GitVcsDriver.GitRemoteStatusOptions {
  readonly refreshMissingPullRequest?: boolean;
  readonly statusDetails?: GitVcsDriver.GitRemoteStatusDetails;
}

export type GitBranchPullRequest = NonNullable<VcsStatusResult["pr"]> & {
  readonly repositoryKey: string | null;
  readonly updatedAt: string | null;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly headSha?: string | null;
};

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly readNonDefaultBranch: GitVcsDriver.GitVcsDriver["Service"]["readNonDefaultBranch"];
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly prepareWorktreeCheckout: GitVcsDriver.GitVcsDriver["Service"]["prepareWorktreeCheckout"];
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
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    readonly branchPullRequest: (
      input: {
        readonly cwd: string;
        readonly branch: string;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
      },
      options?: {
        readonly refresh?: boolean;
        readonly retryFailure?: boolean;
        readonly freshGitState?: boolean;
        readonly confirmTerminal?: boolean;
        readonly includeHeadRepository?: boolean;
      },
    ) => Effect.Effect<GitBranchPullRequest | null, GitManagerServiceError>;
    readonly checkedOutPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly url: string;
    }) => Effect.Effect<boolean>;
  }
>()("un/git/GitManager") {}

const COMMIT_TIMEOUT_MS = 10 * 60_000;
const COMMIT_OUTPUT_LIMIT = 8_000;
const SHORT_SHA_LENGTH = 7;
const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
const STATUS_RESULT_CACHE_CAPACITY = 2_048;

/** Fails a commit with the end of what Git and its hooks printed, where they said why. */
const explainedCommit = <A, E, R>(
  commit: (progress: GitVcsDriver.GitCommitProgress) => Effect.Effect<A, E | GitCommandError, R>,
) =>
  Effect.suspend(() => {
    const lines: Array<string> = [];
    let size = 0;
    return commit({
      onOutputLine: ({ text }) =>
        Effect.sync(() => {
          const line = NodeUtil.stripVTControlCharacters(text).trimEnd();
          lines.push(line);
          size += line.length + 1;
          while (size > COMMIT_OUTPUT_LIMIT && lines.length > 1) size -= lines.shift()!.length + 1;
        }),
    }).pipe(
      Effect.mapError((error) => {
        const detail = lines.join("\n").trim().slice(-COMMIT_OUTPUT_LIMIT);
        return error instanceof GitCommandError && error.exitCode !== undefined && detail !== ""
          ? new GitCommandError({ ...error, detail })
          : error;
      }),
    );
  });

function isNotGitRepositoryError(error: GitCommandError): boolean {
  return isNonRepositoryGitStderr(error.message);
}

function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return null;
  }
  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) {
    return null;
  }
  return {
    subject,
    body: rest
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd(),
  };
}

const stackedActionFailure = (cwd: string, detail: string) =>
  new GitManagerError({ operation: "runStackedAction", cwd, detail });

const nonRepositoryStatusDetails: GitVcsDriver.GitStatusDetails = {
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
};

export const layer = Layer.effect(
  GitManager,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fileSystem = yield* FileSystem.FileSystem;
    const settings = yield* ServerSettings.ServerSettingsService;
    const pullRequests = Option.getOrUndefined(
      yield* Effect.serviceOption(PullRequestHost.PullRequestHost),
    );
    const worktreesDirectory = settings.getSettings.pipe(
      Effect.map((current) => current.worktreesDirectory),
      Effect.orElseSucceed(() => ""),
    );
    const submodules = settings.getSettings.pipe(
      Effect.map((current) => current.worktreeSubmodules ?? "none"),
      Effect.orElseSucceed(() => "none" as const),
    );
    const normalizeStatusCacheKey = (value: string) =>
      fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));

    const readLocalStatus = Effect.fn("readLocalStatus")(function* (
      cwd: string,
      includeBranchChanges: boolean,
    ) {
      const details = yield* git
        .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges })
        .pipe(
          Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(nonRepositoryStatusDetails)),
        );
      return {
        isRepo: details.isRepo,
        hasPrimaryRemote: details.hasOriginRemote,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        ...(details.headSha ? { headSha: details.headSha } : {}),
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        ...(details.branchChanges ? { branchChanges: details.branchChanges } : {}),
      } satisfies VcsStatusLocalResult;
    });
    const makeLocalStatusResultCache = (includeBranchChanges: boolean) =>
      Cache.makeWith((cwd: string) => readLocalStatus(cwd, includeBranchChanges), {
        capacity: STATUS_RESULT_CACHE_CAPACITY,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
      });
    const localStatusResultCache = yield* makeLocalStatusResultCache(true);
    const localStatusWithoutBranchChangesCache = yield* makeLocalStatusResultCache(false);
    const invalidateLocalStatusResultCache = (cwd: string) =>
      normalizeStatusCacheKey(cwd).pipe(
        Effect.flatMap((cacheKey) =>
          Effect.all([
            Cache.invalidate(localStatusResultCache, cacheKey),
            Cache.invalidate(localStatusWithoutBranchChangesCache, cacheKey),
          ]),
        ),
        Effect.asVoid,
      );

    const readRemoteStatus = Effect.fn("readRemoteStatus")(function* (
      cwd: string,
      options?: GitRemoteStatusOptions,
    ) {
      const details =
        options?.statusDetails ??
        (yield* git
          .statusDetailsRemote(cwd, options)
          .pipe(Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(null))));
      if (details === null || !details.isRepo) {
        return null;
      }
      return {
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      } satisfies VcsStatusRemoteResult;
    });
    const remoteStatusResultCache = yield* Cache.makeWith((cwd: string) => readRemoteStatus(cwd), {
      capacity: STATUS_RESULT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
    });
    const invalidateRemoteStatusResultCache = (cwd: string) =>
      normalizeStatusCacheKey(cwd).pipe(
        Effect.flatMap((cacheKey) => Cache.invalidate(remoteStatusResultCache, cacheKey)),
      );

    const localStatus: GitManager["Service"]["localStatus"] = Effect.fn("localStatus")(
      function* (input, options) {
        const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
        return yield* Cache.get(
          options?.includeBranchChanges === false
            ? localStatusWithoutBranchChangesCache
            : localStatusResultCache,
          cacheKey,
        );
      },
    );
    const remoteStatus: GitManager["Service"]["remoteStatus"] = Effect.fn("remoteStatus")(
      function* (input, options) {
        const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
        if (options?.refreshUpstream === false || options?.refreshMissingPullRequest) {
          return yield* readRemoteStatus(cacheKey, options);
        }
        return yield* Cache.get(remoteStatusResultCache, cacheKey);
      },
    );
    const status: GitManager["Service"]["status"] = Effect.fn("status")(function* (input) {
      const [local, remote] = yield* Effect.all([localStatus(input), remoteStatus(input)], {
        concurrency: "unbounded",
      });
      return mergeGitStatusParts(local, remote);
    });
    const invalidateStatus = (cwd: string) =>
      Effect.all([invalidateLocalStatusResultCache(cwd), invalidateRemoteStatusResultCache(cwd)], {
        discard: true,
      });

    const runStackedAction: GitManager["Service"]["runStackedAction"] = Effect.fn(
      "runStackedAction",
    )(
      function* (input, options) {
        const wantsCommit = input.action === "commit" || input.action === "commit_push";
        const wantsPush = input.action === "push" || input.action === "commit_push";
        if (!wantsCommit && !wantsPush) {
          return yield* stackedActionFailure(
            input.cwd,
            "Pull requests are not in this build. Commit and push, then open it on the code host.",
          );
        }
        if (input.featureBranch) {
          return yield* stackedActionFailure(
            input.cwd,
            "Making a feature branch is not in this build. Create and switch to one first.",
          );
        }
        const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
        if (wantsCommit && customCommit === null) {
          return yield* stackedActionFailure(
            input.cwd,
            "A commit needs a message. Give one in commitMessage.",
          );
        }
        const prepare = Effect.gen(function* () {
          const initialStatus = yield* git.statusDetails(input.cwd);
          if (wantsPush && !initialStatus.branch) {
            return yield* stackedActionFailure(input.cwd, "Cannot push from detached HEAD.");
          }
          if (input.expectedBranch !== undefined && initialStatus.branch !== input.expectedBranch) {
            return yield* stackedActionFailure(
              input.cwd,
              `${input.expectedBranch} is no longer checked out at ${input.cwd}. Nothing was changed.`,
            );
          }

          const commit =
            wantsCommit && customCommit !== null
              ? yield* explainedCommit((progress) =>
                  git.commit(input.cwd, customCommit.subject, customCommit.body, {
                    timeoutMs: COMMIT_TIMEOUT_MS,
                    progress,
                    ...(input.expectedBranch !== undefined
                      ? { expectedBranch: input.expectedBranch }
                      : {}),
                    stage: {
                      ...(input.filePaths ? { filePaths: input.filePaths } : {}),
                      unverified: true,
                    },
                  }),
                ).pipe(
                  Effect.map(({ commitSha }) => ({
                    status: "created" as const,
                    commitSha,
                    subject: customCommit.subject,
                  })),
                  Effect.catchTags({
                    GitNothingToCommitError: () =>
                      Effect.succeed({ status: "skipped_no_changes" as const }),
                  }),
                )
              : { status: "skipped_not_requested" as const };
          return { initialStatus, commit };
        });
        const { initialStatus, commit } = yield* options?.withLocalChanges
          ? options.withLocalChanges(prepare)
          : prepare;

        const push = wantsPush
          ? yield* git
              .pushCurrentBranch(input.cwd, initialStatus.branch, {
                expectedBranch: input.expectedBranch,
              })
              .pipe(
                Effect.map((result) => ({
                  status: result.status,
                  branch: result.branch,
                  ...(result.upstreamBranch ? { upstreamBranch: result.upstreamBranch } : {}),
                  ...(result.setUpstream ? { setUpstream: true } : {}),
                })),
              )
          : { status: "skipped_not_requested" as const };

        const committed =
          commit.status === "created"
            ? `Committed ${commit.commitSha.slice(0, SHORT_SHA_LENGTH)}`
            : commit.status === "skipped_no_changes"
              ? "Nothing to commit"
              : null;
        const pushed =
          push.status === "pushed"
            ? `pushed ${push.branch}${push.upstreamBranch ? ` to ${push.upstreamBranch}` : ""}`
            : push.status === "skipped_up_to_date"
              ? `${push.branch} is up to date`
              : null;
        const title = [committed, pushed].filter((part) => part !== null).join(", ");
        return {
          action: input.action,
          branch: { status: "skipped_not_requested" as const },
          commit,
          push,
          pr: { status: "skipped_not_requested" as const },
          toast: {
            title: title.charAt(0).toUpperCase() + title.slice(1),
            cta:
              input.action === "commit" && commit.status === "created"
                ? { kind: "run_action" as const, label: "Push", action: { kind: "push" as const } }
                : { kind: "none" as const },
          },
        };
      },
      (effect, input) => effect.pipe(Effect.ensuring(invalidateStatus(input.cwd))),
    );

    return GitManager.of({
      readNonDefaultBranch: git.readNonDefaultBranch,
      createWorktree: Effect.fn("GitManager.createWorktree")(function* (input, options) {
        return yield* git.createWorktree(input, {
          worktreesDirectory: yield* worktreesDirectory,
          ...options,
          fastCheckout: true,
          submodules: options?.submodules ?? (yield* submodules),
        });
      }),
      updateWorktreeSubmodules: Effect.fn("GitManager.updateWorktreeSubmodules")(function* (input) {
        yield* git.updateWorktreeSubmodules(input.worktreePath, {
          submodules: yield* submodules,
        });
      }),
      status,
      localStatus,
      remoteStatus,
      invalidateLocalStatus: invalidateLocalStatusResultCache,
      prepareWorktreeCheckout: git.prepareWorktreeCheckout,
      invalidateRemoteStatus: invalidateRemoteStatusResultCache,
      invalidateStatus,
      runStackedAction,
      branchPullRequest: (input, options) =>
        pullRequests === undefined
          ? Effect.succeed(null)
          : pullRequests
              .branch({
                cwd: input.cwd,
                branch: input.branch,
                linkOrigin: input.linkOrigin,
                fresh: options?.refresh === true || options?.freshGitState === true,
              })
              .pipe(
                Effect.map((found) =>
                  found === null
                    ? null
                    : ({
                        number: found.number,
                        title: found.title,
                        url: found.url,
                        baseRef: found.baseBranch,
                        headRef: found.headBranch,
                        state: found.state,
                        isDraft: found.isDraft,
                        updatedAt: found.updatedAt,
                        closedAt: found.closedAt,
                        mergedAt: found.mergedAt,
                        repositoryKey: found.repositoryKey,
                      } satisfies GitBranchPullRequest),
                ),
                Effect.mapError(
                  (error) =>
                    new GitManagerError({
                      operation: "branchPullRequest",
                      cwd: input.cwd,
                      detail: error.detail,
                    }),
                ),
              ),
      checkedOutPullRequest: () => Effect.succeed(false),
    });
  }),
);
