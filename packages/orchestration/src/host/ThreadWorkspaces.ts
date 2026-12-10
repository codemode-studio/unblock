// Where a thread works: its own Git worktree on a new branch, or the project folder itself.
// Follows the order of T3 Code's apps/server/src/orchestration-v2/ThreadLaunchService.ts for the worktree:
// temporary branch names and the base-branch fallback, without generated names, setup scripts or task folders.

import * as NodeCrypto from "node:crypto";

import { CheckpointRef, CommandId, ProjectId, type ThreadId } from "@ade/orchestration-contracts";
import {
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
} from "@ade/orchestration-shared/git";
import * as IdAllocator from "@ade/provider-core/server/IdAllocator";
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

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { planProjectCommand } from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";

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

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface PreparedWorkspace {
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

export interface RemovedWorktree {
  readonly worktreePath: string;
  readonly branch: string;
  readonly branchDeleted: boolean;
  /** Why the branch was kept, when it was. */
  readonly branchKept?: string;
  readonly checkpointRefsDeleted: number;
}

interface WorkspaceThread {
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

export class ThreadWorkspaces extends Context.Service<
  ThreadWorkspaces,
  {
    /** The project for `folder`, made once, and the thread's own worktree when it gets one. */
    readonly prepare: (input: {
      readonly folder: string;
      readonly workspace: Workspace | undefined;
    }) => Effect.Effect<PreparedWorkspace, ThreadWorkspaceError>;
    /** Removes the worktree and branch `prepare` made, for a launch that did not go ahead. */
    readonly discard: (input: {
      readonly folder: string;
      readonly prepared: PreparedWorkspace;
    }) => Effect.Effect<void>;
    /** Whether the thread works in a worktree ADE made for it. */
    readonly ownsWorktree: (thread: WorkspaceThread) => Effect.Effect<boolean>;
    /** Removes a thread's own worktree, its branch when merged, and its checkpoint refs. */
    readonly removeWorktree: (input: {
      readonly threadId: ThreadId;
      readonly discardChanges: boolean;
    }) => Effect.Effect<RemovedWorktree, ThreadWorkspaceError>;
  }
>()("ade/orchestration/host/ThreadWorkspaces") {}

const fail = (message: string, cause?: unknown) =>
  Effect.fail(new ThreadWorkspaceError({ message, ...(cause === undefined ? {} : { cause }) }));

/** Keeps a refusal's own message; anything else becomes `message`, with what happened as its cause. */
const explained =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) =>
      error instanceof ThreadWorkspaceError
        ? error
        : new ThreadWorkspaceError({ message, cause: error }),
    );

const TERMINAL_RUNS = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const checkpoints = yield* CheckpointStore.CheckpointStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const digest = yield* Digest.Digest;

  const ensureProject = Effect.fn("ThreadWorkspaces.ensureProject")(function* (folder: string) {
    const projectId = ProjectId.make(`project:${folder}`);
    if (Option.isSome(yield* projects.get(projectId))) return projectId;
    const commandId = CommandId.make(`command:project:${NodeCrypto.randomUUID()}`);
    const planned = planProjectCommand({
      command: {
        type: "project.create",
        commandId,
        projectId,
        title: path.basename(folder) || folder,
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

  /** A temporary `ade/<hex>` name, flattened when a branch named like its prefix already exists. */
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

  const prepare: ThreadWorkspaces["Service"]["prepare"] = Effect.fn("ThreadWorkspaces.prepare")(
    function* ({ folder, workspace }) {
      const projectId = yield* ensureProject(folder);
      if (workspace?.type === "folder") return { projectId, worktreePath: null, branch: null };
      const repositoryRoot = yield* git.repositoryRoot(folder);
      if (repositoryRoot === null) {
        if (workspace === undefined) return { projectId, worktreePath: null, branch: null };
        return yield* fail(
          `${folder} is not a Git repository, so the thread cannot get its own worktree. Start it in the folder instead.`,
        );
      }
      const base = yield* resolveBase(folder, workspace ?? { type: "worktree" });
      const branch = yield* newBranchName(folder);
      const { worktree } = yield* git.createWorktree({
        cwd: folder,
        refName: base.startRef,
        newRefName: branch,
        baseRefName: base.baseRefName,
        path: null,
      });
      return { projectId, worktreePath: worktree.path, branch: worktree.refName };
    },
    (effect, { folder }) => explained(`Could not prepare a worktree for ${folder}.`)(effect),
  );

  const discard: ThreadWorkspaces["Service"]["discard"] = ({ folder, prepared }) =>
    prepared.worktreePath === null || prepared.branch === null
      ? Effect.void
      : git
          .removeWorktree({ cwd: folder, path: prepared.worktreePath, force: true })
          .pipe(
            Effect.andThen(
              git.deleteLocalBranch({ cwd: folder, refName: prepared.branch, force: true }),
            ),
            Effect.ignoreCause({ log: true }),
          );

  const ownsWorktree: ThreadWorkspaces["Service"]["ownsWorktree"] = (thread) =>
    thread.worktreePath === null || thread.branch === null
      ? Effect.succeed(false)
      : isManagedWorktreePath(thread.worktreePath);

  /** Every checkpoint ref of the thread's scopes, listed from the repository itself. */
  const checkpointRefsOf = Effect.fn("ThreadWorkspaces.checkpointRefsOf")(function* (
    threadId: ThreadId,
    cwd: string,
  ) {
    const context = yield* projections.getCheckpointContext(threadId);
    const refs: Array<CheckpointRef> = [];
    for (const scope of context.checkpointScopes) {
      const first = yield* checkpointRefForScopeOrdinal({
        scopeId: scope.id,
        ordinalWithinScope: 0,
      }).pipe(Effect.provideService(Digest.Digest, digest));
      const prefix = first.slice(0, -"ordinal/0".length);
      if (!prefix.startsWith(`${CHECKPOINT_REFS_PREFIX}/`)) continue;
      const listed = yield* driver.execute({
        operation: "ThreadWorkspaces.listCheckpointRefs",
        cwd,
        args: ["for-each-ref", "--format=%(refname)", prefix],
      });
      for (const ref of listed.stdout.split("\n")) {
        if (ref.startsWith(prefix)) refs.push(CheckpointRef.make(ref));
      }
    }
    return refs;
  });

  const removeWorktree: ThreadWorkspaces["Service"]["removeWorktree"] = Effect.fn(
    "ThreadWorkspaces.removeWorktree",
  )(
    function* ({ threadId, discardChanges }) {
      const thread = yield* projections.getThread(threadId);
      const { worktreePath, branch } = thread;
      if (worktreePath === null || branch === null || !(yield* ownsWorktree(thread))) {
        return yield* fail(
          `Thread ${threadId} works in its project folder, not in a worktree ADE made for it, so there is no worktree to remove.`,
        );
      }
      const context = yield* projections.getCheckpointContext(threadId);
      if (context.runs.some((run) => !TERMINAL_RUNS.has(run.status))) {
        return yield* fail(
          `Thread ${threadId} has a run that has not finished. Stop it before removing the worktree.`,
        );
      }
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) {
        return yield* fail(
          `The project of thread ${threadId} is gone, so its repository is unknown.`,
        );
      }
      const cwd = project.value.workspaceRoot;
      if (yield* fileSystem.exists(worktreePath)) {
        const status = yield* driver.execute({
          operation: "ThreadWorkspaces.worktreeStatus",
          cwd: worktreePath,
          args: ["status", "--porcelain", "--untracked-files=normal"],
        });
        if (status.stdout.trim() !== "" && !discardChanges) {
          return yield* fail(
            `The worktree of thread ${threadId} has changes that are not committed. Commit them, or pass discardChanges to remove them with it.`,
          );
        }
        yield* git.removeWorktree({ cwd, path: worktreePath, force: discardChanges });
      } else {
        yield* git.pruneWorktrees({ cwd, worktreePath });
      }
      const refs = yield* checkpointRefsOf(threadId, cwd);
      if (refs.length > 0) {
        yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: refs });
      }
      const kept = !isTemporaryWorktreeBranch(branch)
        ? `${branch} is not a branch ADE named.`
        : yield* git.deleteLocalBranch({ cwd, refName: branch, force: false }).pipe(
            Effect.as(undefined),
            Effect.catch(() =>
              Effect.succeed(
                `${branch} has commits that are not merged into the project's checked-out branch.`,
              ),
            ),
          );
      return {
        worktreePath,
        branch,
        branchDeleted: kept === undefined,
        ...(kept === undefined ? {} : { branchKept: kept }),
        checkpointRefsDeleted: refs.length,
      };
    },
    (effect, { threadId }) =>
      explained(`Could not remove the worktree of thread ${threadId}.`)(effect),
  );

  return ThreadWorkspaces.of({ prepare, discard, ownsWorktree, removeWorktree });
});

export const layer = Layer.effect(ThreadWorkspaces, make);
