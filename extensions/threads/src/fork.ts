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
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ownerOf } from "./attachments.ts";
import {
  atLeast,
  ClientId,
  digest,
  type Drive,
  Message,
  newId,
  notMoved,
  OwnThreadId,
  provenance,
  refuse,
  threadOf,
  withoutHooksFor,
} from "./commands.ts";
import * as Fence from "./fence.ts";

const SideChat = Command.make("threads.sideChat", {
  title: "Ask in a side chat",
  description:
    "Asks about a thread beside it: a side chat has its context, folder, agent and access mode, while it keeps working and its history stays as it is. text is the first question. threads.list with sideChatsOf lists them, and threads.fork makes one a thread of its own.",
  access: "write",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: OwnThreadId,
    text: Schema.optional(Message.text),
    attachments: Message.attachments,
    requestId: Schema.optional(
      ClientId.annotate({
        description: "Retry with the same id and input to get the same side chat and message.",
      }),
    ),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    sideChatOf: ThreadId,
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
    runId: Schema.optional(RunId),
    next: Schema.String,
  }),
});

const CloseSideChat = Command.make("threads.closeSideChat", {
  title: "Close a side chat",
  description:
    "Deletes a side chat nobody has sent a message in. One with a message stays, listed by its thread.",
  access: "write",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({ threadId: ThreadId, deleted: Schema.Boolean }),
});

const Fork = Command.make("threads.fork", {
  title: "Fork a thread",
  description:
    "Starts a thread that continues this one's conversation from a run that ended (runId, default the latest completed), with its agent, model and access mode, in a worktree and branch of its own with that run's files. A side chat's fork gets the files its thread's last run left. threads.mergeBack brings its work back.",
  access: "write",
  expose: ["cli", "agent"],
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
    submodules: Schema.NullOr(ThreadWorkspaces.SubmodulesOutcome),
    files: Schema.optional(
      Schema.Literals(["checkpoint", "head"]).annotate({
        description: "head: the run kept no checkpoint.",
      }),
    ),
    next: Schema.String,
  }),
});

const MergeBack = Command.make("threads.mergeBack", {
  title: "Merge a fork back",
  description:
    "Gives the thread a fork came from what the fork did (up to runId, default its latest completed run) as context for that thread's next turn. Refused while that thread runs or has a queue.",
  access: "write",
  expose: ["cli", "agent"],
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

/** Work that is another's to drive is not forked: a delegated task, a run's step. */
const forkable = (thread: OrchestrationV2AppThread) =>
  isDelegatedAppThread(thread)
    ? refuse(
        "This thread is a task another thread delegated, so it can't be forked. Fork the thread that delegated it.",
      )
    : thread.workflowRun !== undefined
      ? refuse(
          `This thread is a step of ${thread.workflowRun.workflow}'s run ${thread.workflowRun.runId}, which decides what it does, so it can't be forked.`,
        )
      : Effect.void;

/** Only a thread the user sees as its own has side chats. */
const mayHaveSideChats = (thread: OrchestrationV2AppThread) =>
  thread.deletedAt !== null
    ? refuse(`There is no thread ${thread.id}.`)
    : thread.lineage.sideChat === true
      ? refuse(
          `This thread is a side chat already. Ask it with threads.send, or start another from thread ${thread.lineage.parentThreadId}.`,
        )
      : isDelegatedAppThread(thread) || thread.workflowRun !== undefined
        ? refuse(
            "This thread's work goes to another thread or a run, so it has no side chats. Start one from a thread of your own.",
          )
        : Effect.void;

/** A fork of a thread that arrived and was not adopted would keep its fence for good. */
const adoptedIfArrived = (thread: OrchestrationV2AppThread, then: string) =>
  isMovedThreadId(thread.id) &&
  thread.linkOrigin !== undefined &&
  thread.linkOrigin.adopted !== true
    ? refuse(
        `This thread arrived from ${thread.linkOrigin.label} and isn't adopted yet. Adopt it, then ${then}.`,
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
  const threads = yield* ThreadManagementService.ThreadManagementService;

  /** Deletes the thread unless it has a message by the time it is locked. */
  const discardUnused = (threadId: ThreadId) =>
    drive.dispatch({
      type: "thread.delete",
      commandId: CommandId.make(newId("command")),
      threadId,
      onlyIfUnused: true,
    });

  /** A side chat keeps no checkpoints: the folder's files are in those of the thread it shares it with. */
  const latestCheckpoint = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["runs", "checkpoints"]).pipe(
      Effect.mapError(drive.failure),
      Effect.map(({ runs, checkpoints }) => {
        const last = sourceRun(runs, undefined);
        return checkpoints.find(
          (each) => each.id === last?.checkpointId && each.status === "ready",
        );
      }),
    );

  /**
   * The thread's side chat for `id`: the one a call before this one made, else one made now. A
   * deleted one keeps its thread id, so `id` goes on to the next.
   */
  const openSideChat = (
    parent: OrchestrationV2AppThread,
    caller: Caller,
    id: string,
  ): Effect.Effect<
    { readonly chat: OrchestrationV2AppThread; readonly sequence: number },
    Command.Failure
  > =>
    Effect.gen(function* () {
      const { runtimeMode } = yield* drive.threadRecord(parent.id);
      yield* atLeast(
        caller,
        runtimeMode,
        `Thread ${parent.id} runs at ${runtimeMode}, so starting a side chat of it`,
      );
      const threadId = ThreadId.make(`thread:${id}`);
      const known = yield* projections.findThread(threadId).pipe(Effect.mapError(drive.failure));
      if (known !== null && known.deletedAt !== null) {
        const { runs } = yield* projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.mapError(drive.failure));
        return runs.length > 0
          ? yield* refuse("This side chat was deleted. Start another.")
          : yield* openSideChat(parent, caller, digest(id));
      }
      if (known !== null) {
        const sequence = yield* threads
          .getThreadEventSequence(threadId)
          .pipe(Effect.mapError(drive.failure));
        return { chat: known, sequence };
      }
      if (caller.origin !== undefined) {
        yield* drive.underLinkCaps(caller.origin, { starting: true });
      }
      const { sequence } = yield* drive.dispatch({
        type: "thread.fork",
        ...provenance(caller),
        commandId: CommandId.make(newId("command")),
        sourceThreadId: parent.id,
        targetThreadId: threadId,
        sourcePoint: { type: "latest_stable" },
        title: TrimmedNonEmptyString.make("Side chat"),
        sideChat: true,
      });
      return { chat: yield* drive.threadRecord(threadId), sequence };
    });

  yield* Command.handle(SideChat, ({ text, attachments, requestId, ...input }, caller) =>
    Effect.gen(function* () {
      const parentId = yield* threadOf(caller, input.threadId);
      const parent = yield* drive.mayDrive(caller, parentId, "starting a side chat of it");
      yield* notMoved(parent, "starting a side chat of it");
      yield* mayHaveSideChats(parent);
      yield* adoptedIfArrived(parent, "start a side chat of it");
      if (text === undefined && attachments !== undefined) {
        return yield* refuse("Attachments go with a message: pass text too.");
      }
      const id =
        requestId === undefined ? newId("side") : digest(ownerOf(caller), parentId, requestId);
      const { chat, sequence } = yield* drive.withModeHeld(
        parentId,
        openSideChat(parent, caller, id),
      );
      const threadId = chat.id;
      if (text === undefined) {
        return {
          threadId,
          sideChatOf: parentId,
          sequence,
          next: "Ask it something with threads.send, or delete it unused with threads.closeSideChat.",
        };
      }
      const { origin } = caller;
      const sent = yield* (
        origin === undefined
          ? Effect.void
          : drive.underLinkCaps(origin, { except: threadId, starting: false })
      ).pipe(
        Effect.andThen(drive.deliver(caller, chat, { text, attachments, messageId: requestId })),
        Effect.tapError(() => discardUnused(threadId)),
      );
      return {
        threadId,
        sideChatOf: parentId,
        sequence: sent.sequence,
        runId: sent.runId,
        next: "Wait for the answer with threads.wait, then read it with threads.read.",
      };
    }),
  );

  yield* Command.handle(CloseSideChat, ({ threadId }, caller) =>
    Effect.gen(function* () {
      const chat = yield* drive.mayDrive(caller, threadId, "closing it");
      if (chat.lineage.sideChat !== true) {
        return yield* refuse("This thread isn't a side chat. Delete it with threads.delete.");
      }
      yield* discardUnused(threadId);
      return { threadId, deleted: (yield* drive.threadRecord(threadId)).deletedAt !== null };
    }),
  );

  yield* Command.handle(Fork, ({ threadId, runId, title }, caller) =>
    Effect.gen(function* () {
      const source = yield* drive.mayDrive(caller, threadId, "forking it");
      yield* drive.staysHere(source, "forking it");
      yield* adoptedIfArrived(source, "fork it");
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
            ? "This thread has nothing to fork yet. Wait for its first reply, then fork it."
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
      const folder = fenced(caller) ? yield* drive.linkRepository(projectFolder) : projectFolder;
      const kept =
        source.lineage.sideChat === true && source.lineage.parentThreadId !== null
          ? yield* latestCheckpoint(source.lineage.parentThreadId)
          : checkpoints.find((each) => each.id === run.checkpointId && each.status === "ready");
      const prepared =
        source.worktreePath === null
          ? null
          : yield* workspaces
              .prepareFork({
                folder,
                checkpoint: kept?.ref ?? null,
                headOf: source.worktreePath,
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
          ...(prepared === null || prepared.worktreePath === null || prepared.branch === null
            ? {}
            : { workspace: { worktreePath: prepared.worktreePath, branch: prepared.branch } }),
        })
        .pipe(Effect.onError(() => discard));
      const forkOf = { threadId, runId: run.id };
      return {
        threadId: targetThreadId,
        sequence,
        forkOf,
        worktreePath: prepared?.worktreePath ?? null,
        branch: prepared?.branch ?? null,
        agentFolder: prepared?.agentFolder ?? folder,
        submodules: prepared?.submodules ?? null,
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
          "This thread isn't a fork, so there is no thread to merge it back into.",
        );
      }
      const parent = yield* projections
        .getThread(parentThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (parent === null || parent.deletedAt !== null) {
        return yield* refuse(
          "The thread this was forked from was deleted, so there is nothing to merge it back into.",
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
      const runsOf = (id: ThreadId) =>
        projections.getThreadRecords(id, ["runs"]).pipe(
          Effect.map(({ runs }) => runs),
          Effect.mapError(drive.failure),
        );
      const mergeable = (yield* runsOf(threadId)).some((run) =>
        runId === undefined
          ? run.status === "completed" && run.checkpointId !== null
          : run.id === runId,
      );
      if (!mergeable) {
        return yield* refuse(
          runId === undefined
            ? "This fork has nothing to merge back yet. Send it a message and wait for the reply, then merge it back."
            : `Thread ${threadId} has no run ${runId}.`,
        );
      }
      const parentRuns = yield* runsOf(parentThreadId);
      if (
        parentRuns.some(
          (run) => ThreadManagementService.isActiveRun(run) || run.status === "queued",
        )
      ) {
        return yield* refuse(
          "The thread this was forked from is still working or has queued messages. Wait for it to finish, or stop it and clear its queue, then merge back.",
        );
      }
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
