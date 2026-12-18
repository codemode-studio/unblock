// Where a thread works: its own Git worktree on a new branch, or the project folder itself.
// Follows the order of T3 Code's apps/server/src/orchestration-v2/ThreadLaunchService.ts for the worktree:
// temporary branch names and the base-branch fallback, without generated names, setup scripts or task folders.
// The list of worktrees follows reportOrphanWorktrees in its apps/server/src/storageCleanup.ts, and the
// threads that keep a worktree follow its getOrphanedWorktreePathForThread in apps/web/src/worktreeCleanup.ts.

import * as NodeCrypto from "node:crypto";

import {
  CheckpointRef,
  CommandId,
  GitCommandError,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import {
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
} from "@unblock/orchestration-shared/git";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { isSameOrInsideProjectPath } from "@unblock/orchestration-shared/path";
import * as IdAllocator from "@unblock/provider-core/server/IdAllocator";
import type { ProviderAdapterV2RuntimePolicy } from "@unblock/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import {
  beforeRollbackRefForScope,
  checkpointRefForScopeOrdinal,
} from "../orchestration/CheckpointService.ts";
import * as EventSink from "../orchestration/EventSink.ts";
import { planProjectCommand } from "../orchestration/ProjectCommands.ts";
import * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import * as ProjectStore from "../orchestration/ProjectStore.ts";
import { scratchFolderRoot, scratchProjectId } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeIsManagedWorktreePath, managedWorktreesDirectories } from "../worktreesDirectory.ts";

/** How a new thread gets the folder it works in. */
export const Workspace = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("worktree"),
    /** The branch the worktree starts from; the project's current branch when left out. */
    baseBranch: Schema.optional(Schema.NonEmptyString),
    /** Fetch the base branch from its remote first and start from what the remote has. */
    fromRemote: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("folder") }),
]);
export type Workspace = typeof Workspace.Type;

/** What became of a new worktree's submodules; null when its repository has none. */
export const SubmodulesOutcome = Schema.Struct({
  status: Schema.Literals(["initialized", "failed", "off"]),
  detail: Schema.String,
});
export type SubmodulesOutcome = typeof SubmodulesOutcome.Type;

/** A folder in the app's worktrees folder. */
export const WorktreeEntry = Schema.Struct({
  path: Schema.String,
  /** The repository it is a worktree of; null when the folder is not a Git worktree. */
  repository: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  /** Threads that work in it or in a folder inside it. */
  threadIds: Schema.Array(ThreadId),
  uncommittedChanges: Schema.Boolean,
  /** Commits its HEAD has that no other branch has. */
  commitsOnlyHere: NonNegativeInt,
  /** No thread uses it or is being started in it, and its folder has not changed for an hour. */
  unused: Schema.Boolean,
});
export type WorktreeEntry = typeof WorktreeEntry.Type;

/** A repository's branches as a branch picker lists them. */
export const Branches = Schema.Struct({
  /** The branch checked out in the folder; null on a detached HEAD. */
  current: Schema.NullOr(Schema.String),
  /** The branch origin's HEAD names; null without one. */
  defaultBranch: Schema.NullOr(Schema.String),
  /** The current branch, then the default one, then the most recently committed to. */
  branches: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      /** The remote of a remote-tracking branch, whose name starts with it; null for a local one. */
      remote: Schema.NullOr(Schema.String),
      committedAt: Schema.String,
    }),
  ),
  /** More branches than the limit exist. */
  truncated: Schema.Boolean,
});
export type Branches = typeof Branches.Type;

export const DiscardWorktree = Schema.Struct({
  worktreePath: Schema.NonEmptyString,
  branch: Schema.NonEmptyString,
});
export type DiscardWorktree = typeof DiscardWorktree.Type;

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    discardWorktree: Schema.optional(DiscardWorktree),
  },
) {}

export interface PreparedWorkspace {
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  /** Where the agent works: the folder, or the same folder inside the worktree. */
  readonly agentFolder: string;
  readonly submodules: SubmodulesOutcome | null;
}

/** The files Git ignores that were deleted with a worktree: how many, and the first of them. */
export const IgnoredFiles = Schema.Struct({
  count: NonNegativeInt,
  paths: Schema.Array(Schema.String),
});
export type IgnoredFiles = typeof IgnoredFiles.Type;

export interface RemovedWorktree {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly branchDeleted: boolean;
  /** Why the branch was kept, when it was. */
  readonly branchKept?: string;
  readonly ignoredFiles: IgnoredFiles;
  readonly checkpointRefsDeleted: number;
}

/** A thread's worktree that passed every refusal, and what removing it takes. */
export interface PlannedRemoval {
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly branch: string;
  /** Removal skips Git's own refusals: the caller discards changes, or the checks covered submodules Git refuses on. */
  readonly force: boolean;
  /** Other threads that work in it, besides the thread's own children; when there are any, it stays. */
  readonly usedBy: ReadonlyArray<ThreadId>;
  /** The thread and its live subagents and side chats, deleted with it. */
  readonly family: ReadonlyArray<ThreadId>;
  readonly checkpoints: ThreadCheckpoints;
}

/** Where a thread's checkpoint refs live: its repository and the ref prefix of each of its scopes. */
export interface ThreadCheckpoints {
  readonly cwd: string;
  readonly prefixes: ReadonlyArray<string>;
}

interface WorkspaceThread {
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

export class ThreadWorkspaces extends Context.Service<
  ThreadWorkspaces,
  {
    /**
     * A private folder for No project (`null`), or the project and its optional worktree. Until
     * the scope closes, after the thread is recorded, its folders count as in use.
     */
    readonly prepare: (input: {
      readonly folder: string | null;
      readonly workspace: Workspace | undefined;
    }) => Effect.Effect<PreparedWorkspace, ThreadWorkspaceError, Scope.Scope>;
    /**
     * A fork's own worktree of `folder`'s repository, on a new branch from the commit `checkpoint`
     * was taken on and with that checkpoint's files, or from the commit checked out in `headOf`
     * when there is no checkpoint or it is gone. `files` says which. Its folders count as in use
     * until the scope closes.
     */
    readonly prepareFork: (input: {
      readonly folder: string;
      readonly checkpoint: CheckpointRef | null;
      readonly headOf: string;
    }) => Effect.Effect<
      PreparedWorkspace & { readonly files: "checkpoint" | "head" },
      ThreadWorkspaceError,
      Scope.Scope
    >;
    /** The project for `folder`, made once, so the folder is known before any thread works in it. */
    readonly ensureProject: (folder: string) => Effect.Effect<ProjectId, ThreadWorkspaceError>;
    /** The root of the Git repository `folder` is in; null outside one. */
    readonly repositoryRoot: (folder: string) => Effect.Effect<string | null, ThreadWorkspaceError>;
    /** The branches of `folder`'s repository, local ones only unless `remote`, at most `limit`. */
    readonly branches: (
      folder: string,
      options: { readonly remote: boolean; readonly limit: number },
    ) => Effect.Effect<Branches, ThreadWorkspaceError>;
    /** Whether `name` is a branch of `folder`'s repository, as `refs/heads/<name>`. */
    readonly hasLocalBranch: (folder: string, name: string) => Effect.Effect<boolean>;
    /** The commit checked out in `folder`. */
    readonly headCommit: (folder: string) => Effect.Effect<string, ThreadWorkspaceError>;
    /** Whether `folder`'s repository has `commit`. */
    readonly hasCommit: (folder: string, commit: string) => Effect.Effect<boolean>;
    /** Removes the worktree and branch `prepare` made, for a launch that did not go ahead. */
    readonly discard: (input: {
      readonly folder: string | null;
      readonly prepared: PreparedWorkspace;
    }) => Effect.Effect<void>;
    /** Whether the thread works in a worktree Unblock made for it. */
    readonly ownsWorktree: (thread: WorkspaceThread) => Effect.Effect<boolean>;
    /** The folder the thread's agent works in: its project folder, or that folder inside its worktree. */
    readonly agentFolder: (
      thread: Omit<WorkspaceThread, "branch">,
    ) => Effect.Effect<string, ThreadWorkspaceError>;
    /**
     * The policy with the agent started in the thread's folder inside its worktree, as `agentFolder`
     * names it, and the worktree's root among its extra roots. The thread is the first of
     * `threadIds` that is recorded.
     */
    readonly inAgentFolder: (
      threadIds: ReadonlyArray<ThreadId>,
      policy: ProviderAdapterV2RuntimePolicy,
    ) => Effect.Effect<ProviderAdapterV2RuntimePolicy>;
    /** Checks every refusal of removing a thread's own worktree and branch, changing nothing. */
    readonly planRemoval: (input: {
      readonly threadId: ThreadId;
      readonly discardChanges: boolean;
      readonly discardWorktree?: DiscardWorktree | undefined;
    }) => Effect.Effect<PlannedRemoval, ThreadWorkspaceError>;
    /** Removes a planned worktree, the branch Unblock made for it, and the thread's checkpoint refs. */
    readonly remove: (plan: PlannedRemoval) => Effect.Effect<RemovedWorktree, ThreadWorkspaceError>;
    /** Removes a worktree in the app's worktrees folder that no thread uses, and the branch Unblock made for it. */
    readonly removeWorktreeAt: (input: {
      readonly path: string;
      readonly discardChanges: boolean;
    }) => Effect.Effect<RemovedWorktree, ThreadWorkspaceError>;
    /** Every folder in the app's worktrees folder, and who uses it. */
    readonly worktrees: Effect.Effect<ReadonlyArray<WorktreeEntry>, ThreadWorkspaceError>;
    /** Where the thread's checkpoint refs live; null outside a repository. */
    readonly checkpoints: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadCheckpoints | null, ThreadWorkspaceError>;
    /** Deletes the checkpoint refs there are now, and says how many. */
    readonly deleteCheckpoints: (
      checkpoints: ThreadCheckpoints,
    ) => Effect.Effect<number, ThreadWorkspaceError>;
    readonly refuseWhileRunning: (
      threadId: ThreadId,
      doing: string,
    ) => Effect.Effect<void, ThreadWorkspaceError>;
    /** The ref a rollback of the thread leaves holding what its worktree had just before. */
    readonly beforeRollbackRef: (
      threadId: ThreadId,
    ) => Effect.Effect<CheckpointRef, ThreadWorkspaceError>;
    /** Puts back what the worktree had before the last rollback, keeping what it has now in its place. */
    readonly restoreBeforeRollback: (
      threadId: ThreadId,
    ) => Effect.Effect<CheckpointRef, ThreadWorkspaceError>;
  }
>()("unblock/orchestration/host/ThreadWorkspaces") {}

const fail = (message: string, cause?: unknown) =>
  Effect.fail(new ThreadWorkspaceError({ message, ...(cause === undefined ? {} : { cause }) }));

const whatHappened = (error: unknown) => {
  if (error instanceof GitCommandError) {
    return `Git said: ${error.detail
      .replace(/^fatal: /, "")
      .replaceAll(/\s*\n\s*/g, " ")
      .trim()}`;
  }
  return error instanceof Error && error.message !== "" ? error.message : undefined;
};

/** Keeps a refusal's own message; anything else becomes `message` and what happened. */
const explained =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) => {
      if (error instanceof ThreadWorkspaceError) return error;
      const detail = whatHappened(error);
      return new ThreadWorkspaceError({
        message: detail === undefined ? message : `${message} ${detail}`,
        cause: error,
      });
    });

const TERMINAL_RUNS = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;

const IGNORED_PATHS_SHOWN = 20;

const protectCommits = (target: WorktreeTarget, count: number, submodule?: string) => {
  const commits = count === 1 ? "1 commit" : `${count} commits`;
  const checkout = target.branch ?? target.worktreePath;
  const where = submodule ? `${checkout}/${submodule}` : checkout;
  return fail(`This would erase ${commits} in ${where}. Save a copy first.`);
};

const SUBMODULES_OFF: SubmodulesOutcome = {
  status: "off",
  detail:
    "The repository has submodules, which this worktree leaves empty. Set threads.worktreeSubmodules to top-level or recursive to fetch them in new worktrees.",
};

interface ThreadUse {
  readonly threadId: ThreadId;
  readonly folders: ReadonlyArray<string>;
}

const succeeds = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const threadsWorkingIn = (uses: ReadonlyArray<ThreadUse>, folder: string, except?: ThreadId) =>
  uses
    .filter(
      (use) =>
        use.threadId !== except &&
        use.folders.some((each) => isSameOrInsideProjectPath(folder, each)),
    )
    .map((use) => use.threadId);

/** The branch removing a worktree deletes with it: only a branch Unblock made, as `un/<hex>`. */
const deletedBranch = (branch: string | null) =>
  branch !== null && isTemporaryWorktreeBranch(branch) ? branch : null;

interface WorktreeTarget {
  readonly label: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly branch: string | null;
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const checkpoints = yield* CheckpointStore.CheckpointStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const bookkeeping = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    vcsProcess
      .run({ operation: `ThreadWorkspaces.${operation}`, command: "git", cwd, args })
      .pipe(Effect.map((output) => output.stdout.trim()));

  const realOrResolved = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  /** The folders of each thread being started, from before its worktree is made until it is recorded. */
  const starting = new Set<Array<string>>();
  const startingIn = (folder: string) =>
    [...starting].some((folders) =>
      folders.some((each) => isSameOrInsideProjectPath(folder, each)),
    );
  const refuseWhileStarting = (folder: string, label: string) =>
    startingIn(folder)
      ? fail(`A thread is being started in ${label}. Try again once it has started.`)
      : Effect.void;

  const ensureProject = Effect.fn("ThreadWorkspaces.ensureProject")(function* (
    folder: string,
    projectId = ProjectId.make(`project:${folder}`),
  ) {
    if (Option.isSome(yield* projects.get(projectId))) return projectId;
    const commandId = CommandId.make(`command:project:${NodeCrypto.randomUUID()}`);
    const planned = planProjectCommand({
      command: {
        type: "project.create",
        commandId,
        projectId,
        title: projectId === scratchProjectId ? "No project" : path.basename(folder) || folder,
        workspaceRoot: folder,
      },
      state: {
        project: undefined,
        workspaceOwner: Option.getOrUndefined(yield* projects.findActiveByWorkspaceRoot(folder)),
      },
      eventId: yield* ids.allocate.event({ commandId }),
      now: yield* DateTime.now,
    });
    if (Result.isFailure(planned)) {
      // Another thread made it first.
      if (Option.isSome(yield* projects.get(projectId))) return projectId;
      return yield* fail(`Could not record ${folder} as a project.`, planned.failure);
    }
    yield* eventSink.commitProjectCommand({
      commandId,
      projectId,
      commandType: "project.create",
      acceptedAt: yield* DateTime.now,
      event: planned.success,
    });
    return projectId;
  });

  /** Upstream's base-branch rule: the asked-for branch, else the checked-out branch, else HEAD. */
  const resolveBase = Effect.fn("ThreadWorkspaces.resolveBase")(function* (
    folder: string,
    workspace: Extract<Workspace, { type: "worktree" }>,
  ) {
    const asked = workspace.baseBranch;
    const base =
      asked ??
      (yield* git.currentBranch(folder)) ??
      ((yield* git.hasCommit({ cwd: folder, refName: "HEAD" })) ? "HEAD" : null);
    if (base === null) {
      return yield* fail(
        `${folder} has no commits yet, so a worktree has nothing to start from. Commit something first, or work in the folder.`,
      );
    }
    if (workspace.fromRemote === true) {
      const remote = yield* git.resolveWorktreeBaseRemote({ cwd: folder, refName: base });
      const fetched =
        remote === null
          ? null
          : yield* git.fetchWorktreeBaseCommit({ cwd: folder, refName: base, remote });
      if (fetched !== null) {
        return {
          startRef: fetched.commitSha,
          baseRefName: `refs/remotes/${fetched.remoteRefName}`,
        };
      }
    }
    if (!(yield* git.hasCommit({ cwd: folder, refName: base }))) {
      return yield* fail(`There is no branch named ${base} in ${folder}.`);
    }
    return { startRef: base, baseRefName: base };
  });

  /** A temporary `un/<hex>` name, flattened when a branch named like its prefix already exists. */
  const newBranchName = Effect.fn("ThreadWorkspaces.newBranchName")(function* (folder: string) {
    const uuid = NodeCrypto.randomUUID();
    const branch = buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""));
    const parts = branch.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const prefix = `refs/heads/${parts.slice(0, depth).join("/")}`;
      if (yield* git.hasCommit({ cwd: folder, refName: prefix })) {
        return flattenTemporaryWorktreeBranchName(branch);
      }
    }
    return branch;
  });

  const folderPrefixes = new Map<string, string>();
  const prefixOf = Effect.fn("ThreadWorkspaces.prefixOf")(function* (folder: string) {
    const known = folderPrefixes.get(folder);
    if (known !== undefined) return known;
    const prefix = (yield* bookkeeping("folderPrefix", folder, [
      "rev-parse",
      "--show-prefix",
    ])).replace(/\/$/, "");
    folderPrefixes.set(folder, prefix);
    return prefix;
  });

  const scratchLock = yield* Semaphore.make(1);
  const prepareScratch = Effect.gen(function* () {
    const root = scratchFolderRoot(serverConfig.baseDir, path);
    yield* fileSystem.makeDirectory(root, { recursive: true });
    if ((yield* git.repositoryRoot(root)) !== null) {
      return yield* fail("No project needs an Unblock data folder outside a Git checkout.");
    }
    const projectId = yield* scratchLock.withPermits(1)(ensureProject(root, scratchProjectId));
    const agentFolder = yield* fileSystem.makeTempDirectory({ directory: root, prefix: "thread-" });
    return { projectId, worktreePath: agentFolder, branch: null, agentFolder, submodules: null };
  }).pipe(explained("Could not prepare a folder for this conversation."));

  const prepareWorktree = Effect.fn("ThreadWorkspaces.prepare")(
    function* (
      { folder, workspace }: Parameters<ThreadWorkspaces["Service"]["prepare"]>[0],
      writesIndexNext: boolean,
    ) {
      if (folder === null) {
        if (workspace !== undefined) {
          return yield* fail("Choose a project to use its folder or a worktree.");
        }
        return yield* prepareScratch;
      }
      const folders = [folder];
      yield* Effect.acquireRelease(
        Effect.sync(() => starting.add(folders)),
        () => Effect.sync(() => starting.delete(folders)),
      );
      const projectId = yield* ensureProject(folder);
      const inFolder = { projectId, worktreePath: null, branch: null, agentFolder: folder };
      if (workspace?.type === "folder") return { ...inFolder, submodules: null };
      const repositoryRoot = yield* git.repositoryRoot(folder);
      if (repositoryRoot === null) {
        if (workspace === undefined) return { ...inFolder, submodules: null };
        return yield* fail(
          `${folder} is not a Git repository, so the thread cannot get its own worktree. Start it in the folder instead.`,
        );
      }
      const base = yield* resolveBase(folder, workspace ?? { type: "worktree" });
      const prefix = yield* prefixOf(folder);
      if (
        prefix !== "" &&
        !(yield* succeeds(
          bookkeeping("checkTracked", folder, [
            "rev-parse",
            "--verify",
            "--quiet",
            `${base.startRef}:./`,
          ]),
        ))
      ) {
        return yield* fail(
          `${folder} is not tracked in ${base.baseRefName} of the Git repository at ${repositoryRoot}, so a worktree would not have it. Commit the folder first, start the thread on ${repositoryRoot}, or pass workspace {"type":"folder"} to work in ${folder} itself.`,
        );
      }
      const branch = yield* newBranchName(folder);
      let submodules: SubmodulesOutcome | null = null;
      let claimed: string | undefined;
      const { worktree } = yield* git
        .createWorktree(
          {
            cwd: folder,
            refName: base.startRef,
            newRefName: branch,
            baseRefName: base.baseRefName,
            path: null,
          },
          {
            refreshIndexBeforeReturning: writesIndexNext,
            progress: {
              onWorktreeClaimed: (worktreePath) =>
                Effect.map(realOrResolved(worktreePath), (real) => {
                  claimed = worktreePath;
                  folders.push(real);
                }),
              onSubmodulesDisabled: () =>
                Effect.sync(() => {
                  submodules = SUBMODULES_OFF;
                }),
              onSubmodulesFinished: ({ ok, detail }) =>
                Effect.sync(() => {
                  submodules = ok
                    ? { status: "initialized", detail: "The submodules are checked out." }
                    : {
                        status: "failed",
                        detail: `Checking out the submodules failed, so some may be empty: ${detail ?? "Git gave no reason."}`,
                      };
                }),
            },
          },
        )
        .pipe(
          Effect.onInterrupt(() =>
            claimed === undefined
              ? Effect.void
              : discard({
                  folder,
                  prepared: { ...inFolder, worktreePath: claimed, branch, submodules },
                }),
          ),
        );
      return {
        projectId,
        worktreePath: worktree.path,
        branch: worktree.refName,
        agentFolder: prefix === "" ? worktree.path : path.join(worktree.path, prefix),
        submodules,
      };
    },
    (effect, { folder }) => explained(`Could not prepare a worktree for ${folder}.`)(effect),
  );
  const prepare: ThreadWorkspaces["Service"]["prepare"] = (input) => prepareWorktree(input, false);

  const prepareFork: ThreadWorkspaces["Service"]["prepareFork"] = Effect.fn(
    "ThreadWorkspaces.prepareFork",
  )(
    function* ({ folder, checkpoint, headOf }) {
      const base =
        checkpoint === null
          ? null
          : yield* bookkeeping("checkpointBase", folder, [
              "rev-parse",
              "--verify",
              "--quiet",
              `${checkpoint}^1^{commit}`,
            ]).pipe(Effect.orElseSucceed(() => null));
      const prepared = yield* prepareWorktree(
        {
          folder,
          workspace: { type: "worktree", baseBranch: base ?? (yield* headCommit(headOf)) },
        },
        base !== null,
      );
      if (base === null || checkpoint === null || prepared.worktreePath === null) {
        return { ...prepared, files: "head" as const };
      }
      const worktreePath = prepared.worktreePath;
      yield* checkpoints
        .restoreCheckpoint({ cwd: worktreePath, checkpointRef: checkpoint })
        .pipe(Effect.onError(() => discard({ folder, prepared })));
      return { ...prepared, files: "checkpoint" as const };
    },
    (effect, { folder }) => explained(`Could not prepare a fork's worktree of ${folder}.`)(effect),
  );

  const repositoryRoot: ThreadWorkspaces["Service"]["repositoryRoot"] = (folder) =>
    git.repositoryRoot(folder).pipe(explained(`Could not read the Git repository of ${folder}.`));

  const headCommit: ThreadWorkspaces["Service"]["headCommit"] = (folder) =>
    bookkeeping("headCommit", folder, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(
      explained(`Could not read the commit checked out in ${folder}.`),
    );

  const hasCommit: ThreadWorkspaces["Service"]["hasCommit"] = (folder, commit) =>
    succeeds(bookkeeping("hasCommit", folder, ["cat-file", "-e", `${commit}^{commit}`]));

  const hasLocalBranch: ThreadWorkspaces["Service"]["hasLocalBranch"] = (folder, name) =>
    succeeds(
      bookkeeping("hasLocalBranch", folder, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${name}`,
      ]),
    );

  const branches: ThreadWorkspaces["Service"]["branches"] = Effect.fn("ThreadWorkspaces.branches")(
    function* (folder, { remote, limit }) {
      if ((yield* git.repositoryRoot(folder)) === null) {
        return yield* fail(`${folder} is not in a Git repository.`);
      }
      const current = yield* git.currentBranch(folder);
      const originHead = yield* bookkeeping("defaultBranch", folder, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
      ]).pipe(Effect.orElseSucceed(() => ""));
      const listed = (yield* bookkeeping("branches", folder, [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%09%(refname:lstrip=2)%09%(committerdate:iso-strict)%09%(symref)",
        "refs/heads",
        ...(remote ? ["refs/remotes"] : []),
      ]))
        .split("\n")
        .flatMap((line) => {
          const [ref = "", name = "", committedAt = "", symref = ""] = line.split("\t");
          if (name === "" || symref !== "") return [];
          const isRemote = ref.startsWith("refs/remotes/");
          return [{ name, remote: isRemote ? (name.split("/")[0] ?? null) : null, committedAt }];
        });
      const named = originHead.startsWith("origin/") ? originHead.slice("origin/".length) : null;
      const defaultBranch =
        named !== null && (remote || listed.some((branch) => branch.name === named)) ? named : null;
      const priority = (branch: (typeof listed)[number]) =>
        branch.remote !== null
          ? 2
          : branch.name === current
            ? 0
            : branch.name === defaultBranch
              ? 1
              : 2;
      return {
        current,
        defaultBranch,
        branches: listed
          .toSorted((left, right) => priority(left) - priority(right))
          .slice(0, limit),
        truncated: listed.length > limit,
      };
    },
    (effect, folder) => explained(`Could not list the branches of ${folder}.`)(effect),
  );

  const discard: ThreadWorkspaces["Service"]["discard"] = ({ folder, prepared }) =>
    folder === null
      ? fileSystem.remove(prepared.agentFolder).pipe(Effect.ignore)
      : prepared.worktreePath === null || prepared.branch === null
        ? Effect.void
        : git
            .removeWorktree({ cwd: folder, path: prepared.worktreePath, force: true })
            .pipe(
              Effect.andThen(
                bookkeeping("deleteBranch", folder, ["branch", "-D", "--", prepared.branch]),
              ),
              Effect.ignoreCause({ log: true }),
            );

  const ownsWorktree: ThreadWorkspaces["Service"]["ownsWorktree"] = (thread) =>
    thread.worktreePath === null || thread.branch === null
      ? Effect.succeed(false)
      : isManagedWorktreePath(thread.worktreePath);

  const agentFolder: ThreadWorkspaces["Service"]["agentFolder"] = Effect.fn(
    "ThreadWorkspaces.agentFolder",
  )(
    function* (thread) {
      if (thread.projectId === scratchProjectId && thread.worktreePath !== null) {
        return thread.worktreePath;
      }
      const project = yield* projects.get(thread.projectId);
      if (thread.worktreePath === null) {
        if (Option.isNone(project)) {
          return yield* fail(`The project ${thread.projectId} is gone, so its folder is unknown.`);
        }
        return project.value.workspaceRoot;
      }
      if (Option.isNone(project)) return thread.worktreePath;
      const prefix = yield* prefixOf(project.value.workspaceRoot).pipe(
        Effect.orElseSucceed(() => ""),
      );
      return prefix === "" ? thread.worktreePath : path.join(thread.worktreePath, prefix);
    },
    (effect, thread) => explained(`Could not read the project ${thread.projectId}.`)(effect),
  );

  const inAgentFolder: ThreadWorkspaces["Service"]["inAgentFolder"] = (threadIds, policy) =>
    Effect.gen(function* () {
      if (policy.cwd === null) return policy;
      let thread = null;
      for (const threadId of threadIds) {
        thread = yield* projections.findThread(threadId);
        if (thread !== null) break;
      }
      if (thread === null) return policy;
      const { worktreePath } = thread;
      if (worktreePath === null || path.resolve(policy.cwd) !== path.resolve(worktreePath)) {
        return policy;
      }
      const folder = yield* agentFolder(thread);
      if (folder === worktreePath) return policy;
      const info = yield* fileSystem.stat(folder);
      if (info.type !== "Directory") return policy;
      return {
        ...policy,
        cwd: folder,
        workspace: {
          folders: policy.workspace?.folders ?? [],
          extraRoots: [...(policy.workspace?.extraRoots ?? []), worktreePath],
        },
      };
    }).pipe(Effect.orElseSucceed(() => policy));

  const threadUses = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly worktree_path: string | null;
    }>`
      SELECT
        thread_id,
        project_id,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
          AS worktree_path
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
    `;
    const roots = new Map(
      (yield* projects.list()).map((project) => [project.projectId, project.workspaceRoot]),
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(
        Effect.forEach(
          [row.worktree_path, roots.get(ProjectId.make(row.project_id)) ?? null].filter(
            (folder): folder is string => typeof folder === "string" && folder !== "",
          ),
          realOrResolved,
        ),
        (folders): ThreadUse => ({ threadId: ThreadId.make(row.thread_id), folders }),
      ),
    );
  });

  /** The thread and its live subagents and side chats, which upstream deletes with it. */
  const threadFamily = Effect.fn("ThreadWorkspaces.threadFamily")(function* (threadId: ThreadId) {
    const nested = yield* projections.listLiveNestedThreads(threadId);
    const family = new Set<string>([threadId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const child of nested) {
        if (family.has(child.parentThreadId) && !family.has(child.threadId)) {
          family.add(child.threadId);
          grew = true;
        }
      }
    }
    return family;
  });

  /** The ref prefix of each of the thread's checkpoint scopes. */
  const checkpointPrefixes = Effect.fn("ThreadWorkspaces.checkpointPrefixes")(function* (
    threadId: ThreadId,
  ) {
    const context = yield* projections.getCheckpointContext(threadId);
    const prefixes: Array<string> = [];
    for (const scope of context.checkpointScopes) {
      const first = yield* checkpointRefForScopeOrdinal({
        scopeId: scope.id,
        ordinalWithinScope: 0,
      }).pipe(Effect.provideService(Digest.Digest, digest));
      const prefix = first.slice(0, -"ordinal/0".length);
      if (prefix.startsWith(`${CHECKPOINT_REFS_PREFIX}/`)) prefixes.push(prefix);
    }
    return prefixes;
  });

  const deleteCheckpoints: ThreadWorkspaces["Service"]["deleteCheckpoints"] = ({ cwd, prefixes }) =>
    Effect.gen(function* () {
      if (prefixes.length === 0) return 0;
      const listed = yield* bookkeeping("listCheckpointRefs", cwd, [
        "for-each-ref",
        "--format=%(refname)",
        ...prefixes,
      ]);
      const refs = listed
        .split("\n")
        .filter((ref) => prefixes.some((prefix) => ref.startsWith(prefix)))
        .map((ref) => CheckpointRef.make(ref));
      if (refs.length > 0) yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: refs });
      return refs.length;
    }).pipe(explained(`Could not delete the checkpoints in ${cwd}.`));

  const refuseWhileRunning: ThreadWorkspaces["Service"]["refuseWhileRunning"] = Effect.fn(
    "ThreadWorkspaces.refuseWhileRunning",
  )(
    function* (threadId, doing) {
      const context = yield* projections.getCheckpointContext(threadId);
      if (context.runs.some((run) => !TERMINAL_RUNS.has(run.status))) {
        return yield* fail(
          `Thread ${threadId} has a run that has not finished. Stop it before ${doing}.`,
        );
      }
    },
    (effect, threadId) => explained(`Could not read the runs of thread ${threadId}.`)(effect),
  );

  const uncommitted = (folder: string) =>
    Effect.map(
      bookkeeping("worktreeStatus", folder, [
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--untracked-files=normal",
      ]),
      (status) => status !== "",
    );

  /** Git requires force for checked-out submodules even after we check each one for work. */
  const forcedRemoval = Effect.fn("ThreadWorkspaces.forcedRemoval")(function* (
    target: WorktreeTarget,
    discardChanges: boolean,
    discardWorktree?: DiscardWorktree,
  ) {
    if (discardChanges) return true;
    const exists = yield* fileSystem.exists(target.worktreePath);
    const submodules = exists
      ? (yield* bookkeeping("listSubmodules", target.worktreePath, [
          "submodule",
          "foreach",
          "--quiet",
          "--recursive",
          'echo "$displaypath"',
        ]))
          .split("\n")
          .filter((line) => line !== "")
      : [];
    for (const submodule of submodules) {
      const folder = path.join(target.worktreePath, submodule);
      if (yield* uncommitted(folder)) {
        return yield* fail(
          `${target.label} has uncommitted changes in submodule ${submodule}. Commit them or move them out of the worktree first.`,
        );
      }
      const unpushed = Number(
        yield* bookkeeping("countUnpushedCommits", folder, [
          "rev-list",
          "--count",
          "HEAD",
          "--not",
          "--branches",
          "--remotes",
        ]),
      );
      if (unpushed > 0) return yield* protectCommits(target, unpushed, submodule);
    }
    const deleted = deletedBranch(target.branch);
    const tips = [
      ...(exists ? ["HEAD"] : []),
      ...(deleted !== null && (yield* hasLocalBranch(target.cwd, deleted))
        ? [`refs/heads/${deleted}`]
        : []),
    ];
    const onlyHere =
      tips.length === 0
        ? 0
        : Number(
            yield* bookkeeping("countCommitsOnlyHere", exists ? target.worktreePath : target.cwd, [
              "rev-list",
              "--count",
              ...tips,
              "--not",
              ...(deleted === null ? [] : [`--exclude=${deleted}`]),
              "--branches",
              "--remotes",
            ]),
          );
    if (onlyHere > 0) return yield* protectCommits(target, onlyHere);
    const dirty = exists && (yield* uncommitted(target.worktreePath));
    const branch = dirty ? yield* git.currentBranch(target.worktreePath) : null;
    const checkout =
      branch && branch === target.branch
        ? { worktreePath: target.worktreePath, branch }
        : undefined;
    if (discardWorktree) {
      if (
        checkout?.worktreePath !== discardWorktree.worktreePath ||
        checkout.branch !== discardWorktree.branch
      ) {
        return yield* fail("The checkout changed. Check the thread again before deleting it.");
      }
      return true;
    }
    if (dirty) {
      return yield* new ThreadWorkspaceError({
        message: `${target.label} has uncommitted changes. Commit them or move them out of the worktree first.`,
        discardWorktree: checkout,
      });
    }
    return submodules.length > 0;
  });

  /** The shallowest ignored files and folders, as Git lists them without looking inside ignored folders. */
  const ignoredFiles = (worktreePath: string) =>
    bookkeeping("listIgnored", worktreePath, [
      "--no-optional-locks",
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "--no-empty-directory",
    ]).pipe(
      Effect.map((listed): IgnoredFiles => {
        const paths = listed.split("\0").filter((entry) => entry !== "");
        return { count: paths.length, paths: paths.slice(0, IGNORED_PATHS_SHOWN) };
      }),
    );

  const removeTarget = Effect.fn("ThreadWorkspaces.removeTarget")(function* (
    target: WorktreeTarget,
    force: boolean,
  ) {
    const { cwd, worktreePath, branch } = target;
    let ignored: IgnoredFiles = { count: 0, paths: [] };
    if (yield* fileSystem.exists(worktreePath)) {
      ignored = yield* ignoredFiles(worktreePath);
      yield* refuseWhileStarting(yield* realOrResolved(worktreePath), worktreePath);
      yield* git.removeWorktree({ cwd, path: worktreePath, force });
    } else {
      yield* git.pruneWorktrees({ cwd, worktreePath });
    }
    const deleted = deletedBranch(branch);
    const kept =
      branch === null
        ? "The worktree had no branch checked out."
        : deleted === null
          ? `${branch} is not a branch Unblock made.`
          : yield* bookkeeping("deleteBranch", cwd, ["branch", "-D", "--", deleted]).pipe(
              Effect.as(undefined),
              Effect.catch((error) =>
                Effect.succeed(`${deleted} stays. ${whatHappened(error) ?? ""}`.trim()),
              ),
            );
    return {
      branchDeleted: kept === undefined,
      ...(kept === undefined ? {} : { branchKept: kept }),
      ignoredFiles: ignored,
    };
  });

  const planRemoval: ThreadWorkspaces["Service"]["planRemoval"] = Effect.fn(
    "ThreadWorkspaces.planRemoval",
  )(
    function* ({ threadId, discardChanges, discardWorktree }) {
      const thread = yield* projections.getThread(threadId);
      const { worktreePath, branch } = thread;
      if (worktreePath === null || branch === null || !(yield* ownsWorktree(thread))) {
        return yield* fail(
          `Thread ${threadId} works in its project folder, not in a worktree Unblock made for it, so there is no worktree to remove.`,
        );
      }
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) {
        return yield* fail(
          `The project of thread ${threadId} is gone, so its repository is unknown.`,
        );
      }
      const cwd = project.value.workspaceRoot;
      const real = yield* realOrResolved(worktreePath);
      const family = yield* threadFamily(threadId);
      const usedBy = threadsWorkingIn(yield* threadUses, real).filter((user) => !family.has(user));
      const target = { label: `The worktree for ${branch}`, cwd, worktreePath, branch };
      if (usedBy.length === 0) yield* refuseWhileStarting(real, worktreePath);
      if (discardWorktree && usedBy.length) {
        return yield* fail(
          "Another thread now uses this checkout. Check the thread again before deleting it.",
        );
      }
      const force =
        usedBy.length === 0 ? yield* forcedRemoval(target, discardChanges, discardWorktree) : false;
      return {
        threadId,
        cwd,
        worktreePath,
        branch,
        force,
        usedBy,
        family: [...family].map((member) => ThreadId.make(member)),
        checkpoints: { cwd, prefixes: yield* checkpointPrefixes(threadId) },
      };
    },
    (effect, { threadId }) =>
      explained(`Could not remove the worktree of thread ${threadId}.`)(effect),
  );

  const remove: ThreadWorkspaces["Service"]["remove"] = Effect.fn("ThreadWorkspaces.remove")(
    function* (plan) {
      const usedBy =
        plan.usedBy.length > 0
          ? plan.usedBy
          : threadsWorkingIn(
              yield* threadUses,
              yield* realOrResolved(plan.worktreePath),
              plan.threadId,
            );
      if (usedBy.length > 0) {
        return yield* fail(
          `Thread ${usedBy.join(", ")} also works in the worktree of thread ${plan.threadId}, at ${plan.worktreePath}, so it stays.`,
        );
      }
      const removed = yield* removeTarget(
        { label: "", cwd: plan.cwd, worktreePath: plan.worktreePath, branch: plan.branch },
        plan.force,
      );
      return {
        worktreePath: plan.worktreePath,
        branch: plan.branch,
        ...removed,
        checkpointRefsDeleted: yield* deleteCheckpoints(plan.checkpoints),
      };
    },
    (effect, plan) =>
      explained(`Could not remove the worktree of thread ${plan.threadId}.`)(effect),
  );

  const managedRoots = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({ worktreesDirectory: "", previousWorktreesDirectories: [] })),
    );
    return yield* Effect.forEach(
      managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
      realOrResolved,
    );
  });

  const foldersIn = (parent: string) =>
    Effect.gen(function* () {
      const names = yield* fileSystem.readDirectory(parent).pipe(Effect.orElseSucceed(() => []));
      const folders: Array<string> = [];
      for (const name of names) {
        const target = path.join(parent, name);
        const isFolder = yield* Effect.gen(function* () {
          if ((yield* fileSystem.realPath(target)) !== target) return false;
          return (yield* fileSystem.stat(target)).type === "Directory";
        }).pipe(Effect.orElseSucceed(() => false));
        if (isFolder) folders.push(target);
      }
      return folders;
    });

  const linkedWorktree = (folder: string) =>
    Effect.gen(function* () {
      const gitFile = path.join(folder, ".git");
      if ((yield* fileSystem.stat(gitFile)).type !== "File") return null;
      const [commonDir = "", topLevel = ""] = (yield* bookkeeping("readWorktree", folder, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
      ])).split("\n");
      if (topLevel !== folder || commonDir === "") return null;
      const branch = yield* bookkeeping("readBranch", folder, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]).pipe(Effect.orElseSucceed(() => ""));
      return {
        commonDir,
        repository: path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir,
        branch: branch === "" ? null : branch,
      };
    }).pipe(Effect.orElseSucceed(() => null));

  const worktrees: ThreadWorkspaces["Service"]["worktrees"] = Effect.gen(function* () {
    const uses = yield* threadUses;
    const now = yield* Clock.currentTimeMillis;
    const entries: Array<WorktreeEntry> = [];
    const seen = new Set<string>();
    for (const root of yield* managedRoots) {
      for (const repositoryFolder of yield* foldersIn(root)) {
        for (const folder of yield* foldersIn(repositoryFolder)) {
          if (seen.has(folder)) continue;
          seen.add(folder);
          const threadIds = threadsWorkingIn(uses, folder);
          const linked = yield* linkedWorktree(folder);
          const uncommittedChanges =
            linked !== null &&
            (yield* bookkeeping("worktreeStatus", folder, [
              "--no-optional-locks",
              "status",
              "--porcelain",
              "--untracked-files=normal",
            ]).pipe(Effect.orElseSucceed(() => ""))) !== "";
          const commitsOnlyHere =
            linked === null
              ? 0
              : Number(
                  yield* bookkeeping("countCommitsOnlyHere", folder, [
                    "rev-list",
                    "--count",
                    "HEAD",
                    "--not",
                    ...(linked.branch === null ? [] : [`--exclude=${linked.branch}`]),
                    "--branches",
                  ]).pipe(Effect.orElseSucceed(() => "0")),
                ) || 0;
          const modified = Option.getOrNull((yield* fileSystem.stat(folder)).mtime);
          entries.push({
            path: folder,
            repository: linked?.repository ?? null,
            branch: linked?.branch ?? null,
            threadIds,
            uncommittedChanges,
            commitsOnlyHere,
            unused:
              threadIds.length === 0 &&
              !startingIn(folder) &&
              (modified === null || modified.getTime() <= now - ORPHAN_WORKTREE_GRACE_MS),
          });
        }
      }
    }
    return entries;
  }).pipe(explained("Could not list the worktrees."));

  const removeWorktreeAt: ThreadWorkspaces["Service"]["removeWorktreeAt"] = Effect.fn(
    "ThreadWorkspaces.removeWorktreeAt",
  )(
    function* ({ path: asked, discardChanges }) {
      if (!path.isAbsolute(asked)) {
        return yield* fail(`The path must be absolute, not ${asked}.`);
      }
      const folder = yield* fileSystem
        .realPath(asked)
        .pipe(Effect.catch(() => fail(`There is no folder at ${asked}.`)));
      const roots = yield* managedRoots;
      if (!(yield* isManagedWorktreePath(folder))) {
        return yield* fail(
          `${asked} is not a worktree folder in Unblock's worktrees folder (${roots.join(", ")}), so it is not Unblock's to remove.`,
        );
      }
      const linked = yield* linkedWorktree(folder);
      if (linked === null) {
        return yield* fail(`${asked} is not a Git worktree, so there is no worktree to remove.`);
      }
      const registered = (yield* bookkeeping("listWorktrees", folder, [
        "worktree",
        "list",
        "--porcelain",
      ]))
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length));
      const [main] = registered;
      if (main === undefined || !registered.slice(1).includes(folder)) {
        return yield* fail(
          `${asked} is not registered as a worktree of ${linked.repository}, so Unblock leaves it alone.`,
        );
      }
      const usedBy = threadsWorkingIn(yield* threadUses, folder);
      if (usedBy.length > 0) {
        return yield* fail(
          `Thread ${usedBy.join(", ")} works in ${asked}. Delete the thread to remove its worktree.`,
        );
      }
      yield* refuseWhileStarting(folder, asked);
      const target = {
        label: `The worktree at ${asked}`,
        cwd: main,
        worktreePath: folder,
        branch: linked.branch,
      };
      const removed = yield* removeTarget(target, yield* forcedRemoval(target, discardChanges));
      return {
        worktreePath: folder,
        branch: linked.branch,
        ...removed,
        checkpointRefsDeleted: 0,
      };
    },
    (effect, { path: asked }) => explained(`Could not remove the worktree at ${asked}.`)(effect),
  );

  const threadCheckpoints: ThreadWorkspaces["Service"]["checkpoints"] = Effect.fn(
    "ThreadWorkspaces.checkpoints",
  )(
    function* (threadId) {
      const thread = yield* projections.getThread(threadId);
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return null;
      const cwd = project.value.workspaceRoot;
      if (!(yield* checkpoints.isGitRepository(cwd))) return null;
      return { cwd, prefixes: yield* checkpointPrefixes(threadId) };
    },
    (effect, threadId) =>
      explained(`Could not read the checkpoints of thread ${threadId}.`)(effect),
  );

  const rootScope = Effect.fn("ThreadWorkspaces.rootScope")(function* (threadId: ThreadId) {
    const context = yield* projections.getCheckpointContext(threadId);
    const scope = context.checkpointScopes.find(
      (candidate) => candidate.kind === "root_run" && candidate.repositoryPath == null,
    );
    if (scope === undefined) {
      return yield* fail(`Thread ${threadId} has no checkpoints yet.`);
    }
    return scope;
  });

  const beforeRollbackRef: ThreadWorkspaces["Service"]["beforeRollbackRef"] = Effect.fn(
    "ThreadWorkspaces.beforeRollbackRef",
  )(
    function* (threadId) {
      const scope = yield* rootScope(threadId);
      return yield* beforeRollbackRefForScope(scope.id).pipe(
        Effect.provideService(Digest.Digest, digest),
      );
    },
    (effect, threadId) =>
      explained(`Could not read the checkpoints of thread ${threadId}.`)(effect),
  );

  const restoreBeforeRollback: ThreadWorkspaces["Service"]["restoreBeforeRollback"] = Effect.fn(
    "ThreadWorkspaces.restoreBeforeRollback",
  )(
    function* (threadId) {
      yield* refuseWhileRunning(threadId, "restoring it");
      const { cwd } = yield* rootScope(threadId);
      const saved = yield* beforeRollbackRef(threadId);
      if (!(yield* checkpoints.hasCheckpointRef({ cwd, checkpointRef: saved }))) {
        return yield* fail(
          `Thread ${threadId} has not been rolled back, so there is nothing from before a rollback to restore.`,
        );
      }
      const current = CheckpointRef.make(`${saved}-swap`);
      yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [current] });
      yield* checkpoints.captureCheckpoint({ cwd, checkpointRef: current });
      const restored = yield* checkpoints.restoreCheckpoint({
        cwd,
        checkpointRef: saved,
        fallbackToHead: false,
      });
      if (!restored)
        return yield* fail(`The state of thread ${threadId} before its rollback is gone.`);
      yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [saved] });
      yield* checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: current,
        toCheckpointRef: saved,
      });
      yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [current] });
      return saved;
    },
    (effect, threadId) =>
      explained(`Could not restore thread ${threadId} to how it was before its rollback.`)(effect),
  );

  return ThreadWorkspaces.of({
    prepare,
    prepareFork,
    ensureProject: (folder) =>
      ensureProject(folder).pipe(explained(`Could not record ${folder} as a project.`)),
    repositoryRoot,
    branches,
    hasLocalBranch,
    headCommit,
    hasCommit,
    discard,
    ownsWorktree,
    agentFolder,
    inAgentFolder,
    planRemoval,
    remove,
    removeWorktreeAt,
    worktrees,
    checkpoints: threadCheckpoints,
    deleteCheckpoints,
    refuseWhileRunning,
    beforeRollbackRef,
    restoreBeforeRollback,
  });
});

export const layer = Layer.effect(ThreadWorkspaces, make);
