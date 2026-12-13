import { type Caller, fenced } from "@unblock/contracts/caller";
import {
  CommandId,
  isDelegatedAppThread,
  isMovedThreadId,
  type OrchestrationV2AppThread,
  OrchestrationV2DispatchCommandResult,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ProjectionStore from "@unblock/orchestration/orchestration-v2/ProjectionStore";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  atLeast,
  type Drive,
  newId,
  notMoved,
  provenance,
  refuse,
  withoutHooksFor,
} from "./commands.ts";
import * as Fence from "./fence.ts";

const Fork = Command.make("threads.fork", {
  title: "Fork a thread",
  description:
    "Starts a thread that continues this one's conversation from a run that ended (runId, default the latest completed), with its agent, model and access mode, in a worktree and branch of its own with that run's files. threads.mergeBack brings its work back.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: ThreadId,
    runId: Schema.optional(RunId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
    forkOf: Schema.Struct({ threadId: ThreadId, runId: RunId }),
    worktreePath: Schema.NullOr(Schema.String),
    branch: Schema.NullOr(Schema.String),
    agentFolder: Schema.String,
    files: Schema.optional(
      Schema.Literals(["checkpoint", "head"]).annotate({
        description:
          "checkpoint: as the run left them; head: the thread's last commit, as the run kept none.",
      }),
    ),
    next: Schema.String,
  }),
});

const MergeBack = Command.make("threads.mergeBack", {
  title: "Merge a fork back",
  description:
    "Gives the thread a fork came from what the fork did (up to runId, default its latest completed run) as context for that thread's next turn. Files stay on the fork's branch. Refused while that thread runs or has a queue.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId, runId: Schema.optional(RunId) }),
  output: Schema.Struct({
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
    parentThreadId: ThreadId,
    next: Schema.String,
  }),
});

const FORKABLE = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "waiting",
  "failed",
  "interrupted",
  "cancelled",
]);

/** The run a fork starts from: the one named, or the latest that completed. */
const sourceRun = (runs: ReadonlyArray<OrchestrationV2Run>, runId: RunId | undefined) =>
  runId === undefined
    ? runs
        .filter((run) => run.status === "completed")
        .toSorted((left, right) => right.ordinal - left.ordinal)[0]
    : runs.find((run) => run.id === runId);

/** Work that is another's to drive is not forked: a delegated task, a side chat, a run's step. */
const forkable = (thread: OrchestrationV2AppThread) =>
  isDelegatedAppThread(thread)
    ? refuse(
        `Thread ${thread.id} is a task ${thread.lineage.parentThreadId ?? "another thread"} delegated, and a task isn't forked. Fork the thread that delegated it.`,
      )
    : thread.lineage.sideChat === true
      ? refuse(`Thread ${thread.id} is a side chat, and a side chat isn't forked.`)
      : thread.workflowRun !== undefined
        ? refuse(
            `Thread ${thread.id} is a step of ${thread.workflowRun.workflow}'s run ${thread.workflowRun.runId}, and a step isn't forked: its run decides what it does.`,
          )
        : Effect.void;

/** A fork of a thread that arrived and was not adopted would keep its fence for good. */
const adoptedIfArrived = (thread: OrchestrationV2AppThread) =>
  isMovedThreadId(thread.id) &&
  thread.linkOrigin !== undefined &&
  thread.linkOrigin.adopted !== true
    ? refuse(
        `Thread ${thread.id} arrived from ${thread.linkOrigin.label} and isn't adopted yet. Adopt it first with threads.adopt, then fork it.`,
      )
    : Effect.void;

/**
 * A fork keeps its source's link origin. A caller that came through a link forks only threads its
 * own link started, so the fork is that link's too and stays fenced as its source is.
 */
const sameOrigin = (caller: Caller, thread: OrchestrationV2AppThread) =>
  caller.origin === undefined || thread.linkOrigin?.sessionId === caller.origin.link
    ? Effect.void
    : refuse(Fence.notStartedBy(caller.origin, thread.id));

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export const register = Effect.fnUntraced(function* (drive: Drive) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;

  yield* Command.handle(Fork, ({ threadId, runId, title }, caller) =>
    Effect.gen(function* () {
      const source = yield* drive.mayDrive(caller, threadId, "forking it");
      yield* notMoved(source, "forking it");
      yield* adoptedIfArrived(source);
      yield* forkable(source);
      yield* sameOrigin(caller, source);
      if (caller.origin !== undefined) {
        yield* drive.underLinkCaps(caller.origin, { starting: true });
      }
      const { runs, checkpoints } = yield* projections
        .getThreadRecords(threadId, ["runs", "checkpoints"])
        .pipe(Effect.mapError(drive.failure));
      const run = sourceRun(runs, runId);
      if (run === undefined) {
        return yield* refuse(
          runId === undefined
            ? `Thread ${threadId} has no completed run to fork from yet. Wait for its run with threads.wait.`
            : `Thread ${threadId} has no run ${runId}.`,
        );
      }
      if (!FORKABLE.has(run.status)) {
        return yield* refuse(
          `Run ${run.id} of thread ${threadId} is ${run.status}; only a run that ended is forked.`,
        );
      }
      const projectFolder = yield* workspaces
        .agentFolder({ projectId: source.projectId, worktreePath: null })
        .pipe(Effect.mapError(explain));
      const folder = fenced(caller)
        ? yield* drive.linkRepository(projectFolder)
        : projectFolder;
      const checkpoint = checkpoints.find(
        (each) => each.id === run.checkpointId && each.status === "ready",
      );
      const prepared =
        source.worktreePath === null
          ? null
          : yield* workspaces
              .prepareFork({
                folder,
                checkpoint: checkpoint?.ref ?? null,
                fallback: yield* workspaces
                  .headCommit(source.worktreePath)
                  .pipe(Effect.mapError(explain)),
              })
              .pipe(Effect.mapError(explain));
      const discard = prepared === null ? Effect.void : workspaces.discard({ folder, prepared });
      const targetThreadId = ThreadId.make(newId("thread"));
      const { sequence } = yield* drive
        .dispatch({
          type: "thread.fork",
          ...provenance(caller),
          commandId: CommandId.make(newId("command")),
          sourceThreadId: threadId,
          targetThreadId,
          sourcePoint: { type: "run", runId: run.id },
          ...(title === undefined ? {} : { title }),
        })
        .pipe(Effect.onError(() => discard));
      if (prepared !== null) {
        yield* drive
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(newId("command")),
            threadId: targetThreadId,
            branch: prepared.branch,
            worktreePath: prepared.worktreePath,
            expectedWorktreePath: source.worktreePath,
          })
          .pipe(
            Effect.onError(() =>
              drive
                .dispatch({
                  type: "thread.delete",
                  commandId: CommandId.make(newId("command")),
                  threadId: targetThreadId,
                })
                .pipe(Effect.ignore, Effect.andThen(discard)),
            ),
          );
      }
      const forkOf = { threadId, runId: run.id };
      return {
        threadId: targetThreadId,
        sequence,
        forkOf,
        worktreePath: prepared?.worktreePath ?? null,
        branch: prepared?.branch ?? null,
        agentFolder: prepared?.agentFolder ?? folder,
        ...(prepared === null ? {} : { files: prepared.files }),
        next: `Send the fork a message with threads.send; it continues from run ${run.id} of thread ${threadId}.`,
      };
    }).pipe(Effect.scoped, withoutHooksFor(caller)),
  );

  yield* Command.handle(MergeBack, ({ threadId, runId }, caller) =>
    Effect.gen(function* () {
      const fork = yield* drive.mayDrive(caller, threadId, "merging it back");
      yield* notMoved(fork, "merging it back");
      const parentThreadId = fork.lineage.parentThreadId;
      if (fork.lineage.relationshipToParent !== "fork" || parentThreadId === null) {
        return yield* refuse(
          `Thread ${threadId} isn't a fork; only a thread made with threads.fork merges back into the thread it came from.`,
        );
      }
      const parent = yield* projections
        .getThread(parentThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (parent === null || parent.deletedAt !== null) {
        return yield* refuse(
          `Thread ${parentThreadId}, which fork ${threadId} came from, was deleted, so there is nothing to merge it back into.`,
        );
      }
      yield* notMoved(parent, "merging a fork into it");
      if (caller.origin !== undefined && !Fence.mayChange(caller, parent)) {
        return yield* refuse(Fence.notStartedBy(caller.origin, parentThreadId));
      }
      yield* atLeast(
        caller,
        parent.runtimeMode,
        `Thread ${parentThreadId} runs at ${parent.runtimeMode}, so merging a fork into it`,
      );
      const { sequence } = yield* drive.dispatch({
        type: "thread.merge_back",
        ...provenance(caller),
        commandId: CommandId.make(newId("command")),
        sourceThreadId: threadId,
        targetThreadId: parentThreadId,
        sourcePoint: runId === undefined ? { type: "latest_stable" } : { type: "run", runId },
      });
      return {
        sequence,
        parentThreadId,
        next: `Thread ${parentThreadId}'s next turn gets what this fork did as context: send it a message with threads.send.${fork.branch === null ? "" : ` The fork's files stay on its branch ${fork.branch}.`}`,
      };
    }),
  );
});
