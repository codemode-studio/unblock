import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AccessLevel,
  approvesShell,
  type Caller,
  fenced,
  linkConnection,
  mayGrant,
  rank,
} from "@unblock/contracts/caller";
import { levelNeeded } from "@unblock/contracts/command";
import {
  ChatAttachmentId,
  clampedPositiveInt,
  CommandId,
  type EnvironmentId,
  MessageId,
  type ModelSelection,
  NonNegativeInt,
  OrchestrationGetTurnDiffResult,
  OrchestrationV2Command,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2RunStatus,
  OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2AppThread,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadSendResult,
  PositiveInt,
  type ProjectId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  isProviderNativeSubagentThread,
  linkOriginIsFenced,
  RunId,
  RuntimeRequestId,
  ThreadGroup,
  ThreadId,
  ThreadIssueKey,
  ThreadPullRequestKey,
  ThreadTag,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import {
  ComposerContextId,
  OrchestrationMessageContext,
} from "@unblock/orchestration-contracts/composerContext";
import { INSTRUCTIONS_KIND } from "@unblock/orchestration-shared/composerContextReferences";
import { linkNamesToPlainText } from "@unblock/orchestration-shared/threadReferences";
import { deriveThreadTitleSeed } from "@unblock/orchestration-client-runtime/operations/threadTitle";
import * as AttachmentUploads from "@unblock/orchestration/host/attachment-uploads";
import * as CheckpointDiffQuery from "@unblock/orchestration/checkpointing/CheckpointDiffQuery";
import type * as ThreadMoves from "@unblock/orchestration/host/thread-moves";
import * as TaskList from "@unblock/orchestration/host/task-list";
import { listThreadPage } from "@unblock/orchestration/host/thread-list-page";
import * as KeyedLock from "@unblock/orchestration-shared/KeyedLock";
import * as Folders from "@unblock/extension-git/folders";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { THREAD_HISTORY_SNAPSHOT_ROW_LIMIT } from "@unblock/orchestration/orchestration/threadHistoryPaging";
import { SHARED_WORKSPACE_RESTORE_MESSAGE } from "@unblock/orchestration/orchestration/CheckpointRestoreSafety";
import { buildBoundedThreadStreamSnapshot } from "@unblock/orchestration/orchestration/ThreadStream";
import { rejectionText } from "@unblock/orchestration/orchestration/runOutput";
import { userFacingDispatchErrorMessage } from "@unblock/orchestration/orchestration/UserFacingErrors";
import * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import { Command, ExtensionPoint, Registry, Stream as SdkStream } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { initializeGT } from "gt-i18n";

import { ownerOf } from "./attachments.ts";
import * as Fence from "./fence.ts";
import type { Membership } from "./groups.ts";
import * as Provider from "./provider.ts";
import * as Origin from "./origin.ts";
import * as ThreadRead from "./thread-read.ts";
import type * as Unattended from "./unattended.ts";
import * as Workspaces from "./workspaces.ts";

type Member = (typeof OrchestrationV2Command.members)[number];
type MemberOf<T extends string> = Extract<
  Member,
  { readonly fields: { readonly type: { readonly literal: T } } }
>;

const fieldsOf = <M extends Member>(isType: (member: Member) => member is M): M["fields"] => {
  const found = OrchestrationV2Command.members.find(isType);
  if (found === undefined) throw new Error("The orchestration contract lost a command.");
  return found.fields;
};

const ThreadCreate = fieldsOf(
  (member): member is MemberOf<"thread.create"> => member.fields.type.literal === "thread.create",
);
const MessageDispatch = fieldsOf(
  (member): member is MemberOf<"message.dispatch"> =>
    member.fields.type.literal === "message.dispatch",
);
const RunInterrupt = fieldsOf(
  (member): member is MemberOf<"run.interrupt"> => member.fields.type.literal === "run.interrupt",
);
const RuntimeRequestRespond = fieldsOf(
  (member): member is MemberOf<"runtime-request.respond"> =>
    member.fields.type.literal === "runtime-request.respond",
);

/** Runs `effect` with the repository's hooks off for work whose shell commands a person approves. */
export const withoutHooksFor =
  (caller: Caller) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    approvesShell(caller)
      ? Effect.provideService(effect, GitVcsDriver.RepositoryHooks, { _tag: "none" })
      : effect;

const OutputSchema = Schema.Record(Schema.String, Schema.Json);

export const OwnThreadId = Schema.optional(
  ThreadId.annotate({ description: "Omit threadId for this thread." }),
);

export const ClientId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/));

export const CreateInput = Schema.Struct({
  folder: Schema.NullOr(TrimmedNonEmptyString),
  modelSelection: Workspaces.AgentModelSelection,
  accessMode: ThreadCreate.runtimeMode,
  title: Schema.optional(ThreadCreate.title),
  groupId: Schema.optional(
    ThreadGroup.fields.id.annotate({ description: "Join an existing group from threads.list." }),
  ),
  workspace: Schema.optional(ThreadWorkspaces.Workspace),
  owner: Schema.optional(
    ThreadRead.ThreadOwner.annotate({
      description: "Only for an extension's own runs: the thread is a step, kept out of the lists.",
    }),
  ),
  requestId: Schema.optional(
    ClientId.annotate({
      description: "Retry with the same id and input to get the same thread.",
    }),
  ),
  startedBy: Origin.StartedBy,
  taskDepth: Schema.optional(NonNegativeInt),
  unattended: Schema.optional(Schema.Boolean),
});

export const CreateOutput = Schema.Struct({
  threadId: ThreadId,
  sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  agentFolder: Schema.String,
  submodules: Schema.NullOr(ThreadWorkspaces.SubmodulesOutcome),
});

const Create = Command.make("threads.create", {
  title: "Start a thread",
  description:
    "Start with a model from threads.providers. Set folder to null and omit workspace for No project, with its own persistent agentFolder. A Git folder defaults to a new worktree unless workspace selects folder. Send the first message with threads.send.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: CreateInput,
  output: CreateOutput,
});

const Diff = Command.make("threads.diff", {
  title: "Read a thread's changes",
  description:
    "The patch one turn made, or with no turn, everything the thread changed since it started. Omit threadId for this thread.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: OwnThreadId, turn: Schema.optional(PositiveInt) }),
  output: OrchestrationGetTurnDiffResult,
});

const Rollback = Command.make("threads.rollback", {
  title: "Roll a thread back to a turn",
  description:
    "Restores the thread's worktree to how it was after a turn (0 is the thread's start) and rewinds the conversation to it. Pass restoreFiles: false to rewind only the conversation and keep workspace changes (also works outside an Unblock worktree). What the worktree had just before is kept under beforeRollback, and turn beforeRollback puts those files back without changing the conversation.",
  access: "destructive",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: ThreadId,
    turn: Schema.Union([NonNegativeInt, Schema.Literal("beforeRollback")]),
    restoreFiles: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    sequence: Schema.optional(OrchestrationV2DispatchCommandResult.fields.sequence),
    beforeRollback: Schema.String,
  }),
});

const RemoveWorktree = Command.make("threads.removeWorktree", {
  title: "Remove a leftover worktree",
  description:
    "Remove an unused worktree from threads.worktrees and its temporary un/ branch. Only a local person can do this. Uncommitted changes or unique commits, including in submodules, block removal unless discardChanges is set. Git-ignored files such as .env are deleted too and listed in ignoredFiles.",
  access: "destructive",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    path: Schema.String,
    discardChanges: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    worktreePath: Schema.String,
    branch: Schema.NullOr(Schema.String),
    branchDeleted: Schema.Boolean,
    branchKept: Schema.optional(Schema.String),
    ignoredFiles: ThreadWorkspaces.IgnoredFiles,
    checkpointRefsDeleted: Schema.Number,
  }),
});

const Worktrees = Command.make("threads.worktrees", {
  title: "List worktrees",
  description:
    "List managed worktrees, repositories, branches, threads, local changes and unique commits. An unused worktree has no current or starting thread and no changes for an hour. Pass its path to threads.removeWorktree.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({}),
  output: Schema.Array(ThreadWorkspaces.WorktreeEntry),
});

const DELETE_WAIT_SECONDS = 30;
const CAPTURED_AFTER = new Set(["completed", "interrupted", "cancelled"]);

const SideChatsDeleted = Schema.optional(
  PositiveInt.annotate({ description: "How many side chats are deleted with the thread." }),
);

const CheckDelete = Command.make("threads.checkDelete", {
  title: "Check a thread before deletion",
  description: "Check for work at risk without stopping runs. Requires threads.delete access.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Union([
    Schema.Struct({ allowed: Schema.Literal(true), sideChats: SideChatsDeleted }),
    Schema.Struct({
      allowed: Schema.Literal(false),
      reason: Schema.String,
      discardWorktree: Schema.optional(ThreadWorkspaces.DiscardWorktree),
      sideChats: SideChatsDeleted,
    }),
  ]),
});

const Delete = Command.make("threads.delete", {
  title: "Delete a thread",
  description: `Delete thread, side chats, subagents, checkpoints, unshared managed worktrees (including ignored files) and temporary un/ branches. Pass discardWorktree from threads.checkDelete only to lose that checkout’s edits. discardChanges also discards unique commits and child work. Refuse if runs don't stop in ${DELETE_WAIT_SECONDS}s.`,
  access: "destructive",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: ThreadId,
    discardChanges: Schema.optional(Schema.Boolean),
    discardWorktree: Schema.optional(ThreadWorkspaces.DiscardWorktree),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
    checkpointRefsDeleted: Schema.Number,
    worktree: Schema.NullOr(
      Schema.Struct({
        worktreePath: Schema.String,
        branch: Schema.NullOr(Schema.String),
        removed: Schema.Boolean,
        kept: Schema.optional(Schema.String),
        branchDeleted: Schema.Boolean,
        branchKept: Schema.optional(Schema.String),
        ignoredFiles: Schema.optional(ThreadWorkspaces.IgnoredFiles),
      }),
    ),
  }),
});

const CheckSend = Command.make("threads.checkSend", {
  title: "Check a send",
  description: "Check your threads.send messageId. An in-flight message may still arrive.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId, messageId: ClientId }),
  output: Schema.Struct({ messageId: MessageId, recorded: Schema.Boolean }),
});

const MessageAttachments = Schema.optional(
  Schema.Array(ChatAttachmentId)
    .check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS))
    .annotate({ description: "Ids threads.attachmentFinish gave." }),
);

/** A message as its sender writes it; `threads.send` and `threads.sideChat` share it. */
export const Message = { text: MessageDispatch.text, attachments: MessageAttachments };

const Send = Command.make("threads.send", {
  title: "Send a message to a thread",
  description:
    "Auto (default) starts an idle thread or steers the active run, queuing if unsupported. Queue waits for the run to end. Steer and restart require an active run. Defaults to this thread and its model. Returns the delivery and run.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: Schema.Struct({
    threadId: OwnThreadId,
    ...Message,
    modelSelection: Schema.optional(Workspaces.AgentModelSelection),
    mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
    messageId: Schema.optional(
      ClientId.annotate({
        description:
          "Choose a unique id per message. Reuse it to get the original result without resending. The returned id is scoped to the thread.",
      }),
    ),
    outputSchema: Schema.optional(
      OutputSchema.annotate({
        description: "JSON Schema for the result returned by threads.wait.",
      }),
    ),
    instructions: Schema.optional(
      Schema.String.check(Schema.isMaxLength(8_000)).annotate({ description: "For the app only." }),
    ),
    unattended: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    messageId: MessageId,
    runId: RunId,
    status: OrchestrationV2RunStatus,
    delivery: OrchestratorMcpThreadSendResult.fields.delivery,
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
  }),
});

/** As large as the schema may be: a result travels in threads.wait and threads.read to callers' contexts. */
const MAX_OUTPUT_CHARS = 32_000;

const SubmitOutput = Command.make("threads.submitOutput", {
  title: "Submit a run's result",
  description:
    "Returns this turn's result as data, when its message asked for one. json: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200_000)) }),
  output: Schema.Struct({ runId: RunId }),
});

const Interrupt = Command.make("threads.interrupt", {
  title: "Stop a run",
  description:
    "Stops the active run or the one named by runId, or the background work an ended run left. With followRestart, stops that run's continuation. Holds a pending send until threads.startQueued. Returns no_active_run if idle. With holdQueue, also holds queued messages. Omit threadId for this thread.",
  access: "write",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: OwnThreadId,
    runId: Schema.optional(RunId),
    followRestart: Schema.optional(Schema.Boolean),
    reason: RunInterrupt.reason,
    holdQueue: Schema.optional(Schema.Boolean),
  }),
  output: OrchestratorMcpThreadInterruptResult,
});

const Respond = Command.make("threads.respond", {
  title: "Answer an agent's request",
  description:
    "Approves or declines a request, or answers a question, that an agent is waiting on. threads.read lists the ids under pendingRequestIds.",
  access: "destructive",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: OwnThreadId,
    requestId: RuntimeRequestRespond.requestId,
    decision: RuntimeRequestRespond.decision,
    feedback: RuntimeRequestRespond.feedback,
    answers: RuntimeRequestRespond.answers,
  }),
  output: OrchestrationV2DispatchCommandResult,
});

const List = Command.make("threads.list", {
  title: "List threads",
  description:
    "Lists the threads that are not settled, most recently updated first, with whether each waits for input; settled true lists the settled ones instead. waitingForPerson lists only those waiting for a person's answer or approval, the steps of other extensions' runs and side chats included; forksOf only a thread's forks; sideChatsOf only a thread's side chats; group and tag only a group's or a tag's. Page with cursor; read one with threads.read.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    settled: Schema.optional(Schema.Boolean),
    cursor: Schema.optional(
      Schema.String.annotate({ description: "nextCursor of the last page." }),
    ),
    limit: Schema.optional(clampedPositiveInt(100)).annotate({
      description: `Default ${ThreadRead.DEFAULT_LIST_LIMIT}, max 100.`,
    }),
    waitingForPerson: Schema.optional(Schema.Boolean),
    forksOf: Schema.optional(ThreadId),
    sideChatsOf: Schema.optional(ThreadId),
    owner: Schema.optional(
      Schema.Struct({
        extension: Schema.optional(ThreadRead.ThreadOwner.fields.extension),
        reference: Schema.optional(ThreadRead.ThreadOwner.fields.reference),
      }).annotate({
        description:
          "Only steps of extensions' runs: of this extension's, or of every extension's when extension is left out.",
      }),
    ),
    issue: Schema.optional(
      ThreadIssueKey.annotate({
        description:
          "Only threads this issue is linked to, settled ones too unless settled is given; source-control.issue gives its fields.",
      }),
    ),
    pullRequest: Schema.optional(
      ThreadPullRequestKey.annotate({
        description:
          "Only threads this pull request is linked to, settled ones too unless settled is given; repository is owner/name.",
      }),
    ),
    group: Schema.optional(
      ThreadGroup.fields.id.annotate({
        description:
          "Only the threads in the group with this id, settled ones too unless settled is given.",
      }),
    ),
    tag: Schema.optional(
      ThreadTag.annotate({
        description: "Only threads with this tag, settled ones too unless settled is given.",
      }),
    ),
  }),
  output: Schema.Struct({
    threads: Schema.Array(ThreadRead.ThreadListItem),
    nextCursor: Schema.NullOr(Schema.String),
    total: NonNegativeInt,
  }),
});

const Status = Command.make("threads.status", {
  title: "Count threads at work",
  description:
    "How many threads that are not settled have a run in progress, one waiting for a person among them, how many have a request waiting for a person, and how many steps extensions' runs have.",
  access: "read",
  expose: ["cli"],
  acceptsLinks: true,
  input: Schema.Struct({}),
  output: Schema.Struct({
    runsInProgress: NonNegativeInt,
    waitingForInput: NonNegativeInt,
    steps: NonNegativeInt,
  }),
});

const Read = Command.make("threads.read", {
  title: "Read a thread",
  description:
    "A thread, its recent runs and its latest items, cut to fit an agent's context. view messages (the default) or activity (every item). Older items: beforePosition set to earlierPosition; from the start: afterPosition -1, then nextPosition. Cut-off text: itemId with textOffset set to nextTextOffset. Omit threadId for this thread.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: Schema.Struct({
    threadId: OwnThreadId,
    view: OrchestratorMcpThreadReadInput.fields.view,
    beforePosition: OrchestratorMcpThreadReadInput.fields.beforePosition,
    afterPosition: OrchestratorMcpThreadReadInput.fields.afterPosition,
    itemId: OrchestratorMcpThreadReadInput.fields.itemId,
    textOffset: OrchestratorMcpThreadReadInput.fields.textOffset,
    limit: OrchestratorMcpThreadReadInput.fields.limit,
    runLimit: OrchestratorMcpThreadReadInput.fields.runLimit,
    maxCharsPerItem: OrchestratorMcpThreadReadInput.fields.maxCharsPerItem,
  }),
  output: ThreadRead.ThreadReadResult,
});

const WAIT_DEFAULT_SECONDS = 30;
const WAIT_MAX_SECONDS = 300;

const Wait = Command.make("threads.wait", {
  title: "Wait for a thread",
  description: `Returns once the thread's run ends or fails, or it waits for a person's answer or approval, or after timeoutSeconds (default ${WAIT_DEFAULT_SECONDS}, max ${WAIT_MAX_SECONDS}; 0 only looks) with timedOut true. An idle thread returns at once, unless afterSequence, the sequence a call returned, asks for a change after it. Call it instead of polling threads.read, and follow next. A thread's agent cannot wait on its own thread.`,
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: Schema.Struct({
    threadId: ThreadId,
    timeoutSeconds: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    afterSequence: Schema.optional(NonNegativeInt),
    runId: Schema.optional(
      RunId.annotate({
        description:
          "Wait for this run to end, following the run a restart continues it as. resultRun names the run that ended.",
      }),
    ),
    untilDelegatedWorkSettled: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Also wait for the tasks the thread delegated, and the runs their results wake, to end. resultRun then names the run with the thread's final answer.",
      }),
    ),
  }),
  output: Schema.Struct({
    threadId: ThreadId,
    status: OrchestrationV2ShellThreadStatus,
    timedOut: Schema.Boolean,
    runId: Schema.NullOr(RunId),
    pendingRequestIds: Schema.Array(RuntimeRequestId),
    sequence: NonNegativeInt,
    next: Schema.String,
    move: Schema.optional(ThreadRead.ThreadMove),
    resultRun: Schema.optional(Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus })),
    ...ThreadRead.RunOutputFields,
  }),
});

const STILL_WORKING = new Set(["preparing", "queued", "starting", "running"]);

/**
 * Whether a thread has stopped needing to be waited on: its run is over, it waits for a person,
 * or its move has departed or failed.
 */
const doneWaiting = (shell: OrchestrationV2ThreadShell) => {
  if (shell.handoff?.state === "departing") return false;
  const { status, waitingForInput } = ThreadRead.listItem(shell);
  return waitingForInput || !STILL_WORKING.has(status);
};

/** Whether the thread is at `sequence` past the one a caller asked to wait after, if any. */
const changedAfter = (after: number | undefined, sequence: number) =>
  after === undefined || sequence > after;

const nextAfterWait = (wait: {
  readonly status: string;
  readonly timedOut: boolean;
  readonly waitingForInput: boolean;
  readonly sequence: number;
  readonly move?: ThreadRead.ThreadMove | undefined;
  readonly owesOutput?: true;
}) =>
  wait.move?.state === "departed"
    ? `This thread continues on ${wait.move.machine} as ${wait.move.threadId}: wait there with machines.call threads.wait.`
    : wait.move?.state === "departing" && wait.timedOut
      ? `Still moving to ${wait.move.machine}. Call threads.wait again with afterSequence ${wait.sequence}.`
      : wait.move?.state === "failed" && !STILL_WORKING.has(wait.status)
        ? `The move to ${wait.move.machine} failed: ${wait.move.error} The thread stays here; threads.handoffCancel dismisses the failure.`
        : wait.waitingForInput
          ? "It waits for a person: read the request with threads.read, then answer it with threads.respond and an id from pendingRequestIds."
          : wait.timedOut
            ? `Still ${wait.status}. Call threads.wait again with afterSequence ${wait.sequence}; don't poll threads.read in between.`
            : wait.status === "idle"
              ? "The thread has no run to wait for. Start one with threads.send."
              : wait.owesOutput === true && wait.status === "completed"
                ? "The run ended without submitting the result it was asked for. A later turn can still submit it: send a message asking for it, then wait again."
                : `The run is ${wait.status}. Read what it did with threads.read.`;

const Exists = Command.make("threads.exists", {
  title: "Check whether a thread exists",
  description: "Includes threads outside the current sidebar page and archived threads.",
  access: "read",
  expose: ["palette", "cli", "link"],
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({
    exists: Schema.Boolean,
    /** The access that changing what its agent takes in needs. */
    accessMode: Schema.optional(AccessLevel),
    projectId: Schema.optional(Schema.String),
  }),
});

const Get = Command.make("threads.get", {
  title: "Read a thread in full",
  description:
    "The thread's detail snapshot with its latest history, as the threads.thread stream starts; threads.read is the form that fits an agent's context.",
  access: "read",
  expose: ["palette", "cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({
    ...OrchestrationV2ThreadDetailSnapshot.fields,
    agentFolder: Schema.String,
  }),
});

const Providers = Command.make("threads.providers", {
  title: "List agents",
  description:
    "The agents a thread can run, and why one that is not available cannot. A model choice is an agent's id as instanceId and one of its models' slug as model.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({}),
  output: Schema.Array(Provider.Descriptor),
});

const ProviderChanges = SdkStream.make("threads.providerChanges", {
  title: "Agents as they change",
  description:
    "The agents threads.providers lists, as one list now and again whenever an agent is offered, finishes checking whether it can run, signs in or out, or is withdrawn.",
  input: Schema.Struct({}),
  item: Schema.Array(Provider.Descriptor),
  access: "read",
  acceptsLinks: true,
});

export const newId = (prefix: string) => `${prefix}:${NodeCrypto.randomUUID()}`;

export const digest = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url");

const instructionsContext = (instructions: string) =>
  OrchestrationMessageContext.make({
    version: 1,
    records: [
      {
        version: 1,
        contextId: ComposerContextId.make(INSTRUCTIONS_KIND),
        kind: INSTRUCTIONS_KIND,
        label: "Instructions",
        payload: instructions,
      },
    ],
  });

const storedMessageId = (threadId: ThreadId, clientId: string) =>
  MessageId.make(`sent:${digest(threadId, clientId)}`);

/** The person at a machine linked at full access: the link says when it calls for an agent. */
export const linkedPerson = (caller: Caller) =>
  linkConnection(caller) && caller.level === "full-access";

export const provenance = (caller: Caller) =>
  caller.who === "agent" && !linkedPerson(caller)
    ? ({ createdBy: "agent", creationSource: "mcp" } as const)
    : caller.who === undefined || caller.who === "person" || linkedPerson(caller)
      ? ({ createdBy: "user", creationSource: "web" } as const)
      : ({ createdBy: "system", creationSource: "server" } as const);

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));

const fence = (caller: Caller, threadId: ThreadId, thread: Parameters<typeof Fence.mayChange>[1]) =>
  Fence.mayChange(caller, thread) || caller.origin === undefined
    ? Effect.void
    : refuse(Fence.notStartedBy(caller.origin, threadId));

type Handoff = NonNullable<OrchestrationV2ThreadShell["handoff"]>;

/** A thread moving away, or moved, only reads here. */
export const notMoved = (thread: { readonly handoff?: Handoff | undefined }, doing: string) =>
  thread.handoff?.state === "departed"
    ? refuse(
        `This thread moved to ${thread.handoff.label}, where it continues as ${thread.handoff.threadId}, so it only reads here and ${doing} is refused. Continue it there with machines.call, machine ${thread.handoff.label}.`,
      )
    : thread.handoff?.state === "departing"
      ? refuse(
          `This thread is moving to ${thread.handoff.label}, so it only reads here and ${doing} is refused. Wait for the move with threads.wait, or cancel it with threads.handoffCancel.`,
        )
      : Effect.void;

export const notOwnAgent = (caller: Caller, threadId: ThreadId, doing: string) =>
  caller.thread === threadId
    ? refuse(`A thread's agent cannot ${doing} its own thread; the person using Unblock does.`)
    : Effect.void;

/**
 * A thread's agent acts only on its own thread; other callers name the thread they mean. A
 * linked machine's agent is held to the threads its link started instead.
 */
const ownThread = (caller: Caller, threadId: ThreadId, tasks = false) =>
  caller.thread === undefined || caller.sentForAgent === true || caller.thread === threadId
    ? Effect.void
    : refuse(
        `The agent of thread ${caller.thread} can act only on its own thread${tasks ? " and the tasks it delegated" : ""}, not on ${threadId}.`,
      );

/** A task the caller's thread delegated: a subagent thread Unblock runs, not its provider. */
const delegatedBy = (
  caller: Caller,
  thread: Pick<OrchestrationV2AppThread, "lineage" | "creationSource">,
) =>
  caller.thread !== undefined &&
  thread.lineage.parentThreadId === caller.thread &&
  thread.lineage.relationshipToParent === "subagent" &&
  !isProviderNativeSubagentThread(thread);

/** The thread a call names, or the caller's own thread when it names none. */
export const threadOf = (caller: Caller, threadId: ThreadId | undefined) =>
  threadId !== undefined
    ? Effect.succeed(threadId)
    : caller.thread !== undefined
      ? Effect.succeed(ThreadId.make(caller.thread))
      : refuse("Pass threadId: only a thread's own agent can leave it out.");

/** Nobody hands an agent more access than they have themselves. */
export const atLeast = (caller: Caller, mode: AccessLevel, doing: string) =>
  mayGrant(caller, mode)
    ? Effect.void
    : refuse(`${doing} needs the ${mode} level; this caller has ${caller.level}.`);

/** The folder as one real, absolute directory, so every spelling of it is one project. */
export const realFolder = (folder: string) =>
  Effect.suspend(() => {
    if (!NodePath.isAbsolute(folder)) {
      return refuse(`The folder must be an absolute path, not ${folder}.`);
    }
    const real = NodeFS.realpathSync.native(folder, { encoding: "utf8" });
    return NodeFS.statSync(real).isDirectory()
      ? Effect.succeed(TrimmedNonEmptyString.make(real))
      : refuse(`${folder} is a file, not a folder.`);
  }).pipe(Effect.catchDefect(() => refuse(`There is no folder at ${folder}.`)));

const isInside = (folder: string, parent: string) => {
  const relative = NodePath.relative(parent, folder);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

export const realOrNothing = (folder: string) => {
  try {
    return [NodeFS.realpathSync.native(folder, { encoding: "utf8" })];
  } catch {
    return [];
  }
};

export const insideAny = (folder: string, parents: ReadonlyArray<string>) =>
  parents.some((parent) => isInside(folder, parent));

const notListed = (folder: string) =>
  refuse(
    `The machine this ran on doesn't let linked machines start work in ${folder}, so nothing was started. Its owner can allow a folder there with the setting threads.linkFolders.`,
  );

const IN_PROGRESS = new Set([...STILL_WORKING, "waiting"]);
const STATUS_PAGE = 500;
const RUNNING_PER_LINK = 8;
const KEPT_PER_LINK = 32;

const stamp = (caller: Caller) =>
  caller.origin === undefined
    ? {}
    : {
        linkOrigin: {
          sessionId: TrimmedNonEmptyString.make(caller.origin.link),
          label: caller.origin.label,
          access: caller.level,
        },
      };

interface Agents {
  readonly list: Effect.Effect<ReadonlyArray<Provider.Descriptor>>;
  readonly checked: (id: string) => Effect.Effect<void>;
  readonly changes: Stream.Stream<ReadonlyArray<Provider.Descriptor>>;
  readonly reasonFor: (id: string) => string | undefined;
}

export type Drive = Effect.Success<ReturnType<typeof register>>;

/** Only an extension running commands as an automation or a bot makes a thread a step of its run. */
const ownerFor = (caller: Caller, owner: ThreadRead.ThreadOwner | undefined) =>
  owner === undefined
    ? Effect.succeed(undefined)
    : (caller.who === "automation" || caller.who === "bot") &&
        caller.extension !== undefined &&
        caller.thread === undefined &&
        caller.origin === undefined
      ? caller.extension === owner.extension
        ? Effect.succeed(owner)
        : refuse(
            `Extension ${caller.extension} can make a thread a step only of its own runs: owner.extension must be ${caller.extension}, not ${owner.extension}.`,
          )
      : refuse(
          "Only an extension running commands as an automation or a bot makes a thread a step of its run; a person, an agent or a linked machine starts a thread of its own.",
        );

export const register = Effect.fnUntraced(function* (
  agents: Agents,
  linkFolders: Effect.Effect<ReadonlyArray<string>>,
  moves: ThreadMoves.ThreadMoves,
  machine: EnvironmentId,
  groups: Membership,
  starts: Origin.Starts,
  unattended: Unattended.Marks,
  isPrivate: (folder: string) => boolean,
) {
  const registry = yield* Registry;
  const failure = (cause: unknown) =>
    new Command.Failure({
      reason:
        cause instanceof ThreadManagementService.ThreadManagementProviderInstanceDisabledError
          ? (agents.reasonFor(cause.instanceId) ??
            `No agent named ${cause.instanceId} is available. Turn on the extension that provides it, or choose an agent from threads.providers.`)
          : (userFacingDispatchErrorMessage(cause) ??
            (cause instanceof Error ? cause.message : "The orchestrator refused the command.")),
    });
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const diffs = yield* CheckpointDiffQuery.CheckpointDiffQuery;
  const uploads = yield* AttachmentUploads.AttachmentUploads;
  const titleLabels = yield* Effect.cached(
    Effect.promise(() => initializeGT({ defaultLocale: "en" })),
  );
  const turnCheckpoints = (threadId: ThreadId, readyOnly = true) =>
    threads.getThreadSnapshotWindow(threadId, { rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT }).pipe(
      Effect.mapError(failure),
      Effect.map(({ projection }) => {
        const roots = new Set(
          projection.checkpointScopes
            .filter((scope) => scope.kind === "root_run" && scope.repositoryPath === undefined)
            .map((scope) => scope.id),
        );
        return projection.checkpoints.flatMap((checkpoint) =>
          roots.has(checkpoint.scopeId) &&
          (readyOnly ? checkpoint.status === "ready" : checkpoint.status !== "stale") &&
          (checkpoint.appRunOrdinal !== null || checkpoint.ordinalWithinScope === 0)
            ? [{ turn: checkpoint.appRunOrdinal ?? 0, checkpoint }]
            : [],
        );
      }),
    );
  const threadRecord = (threadId: ThreadId) =>
    projections.getThread(threadId).pipe(Effect.mapError(failure));
  /** The thread, when the caller may change it. */
  const changeable = (caller: Caller, threadId: ThreadId) =>
    threadRecord(threadId).pipe(Effect.tap((thread) => fence(caller, threadId, thread)));
  /**
   * For a link below full access, at most RUNNING_PER_LINK threads it started have a run in
   * progress, besides `except`, and with `starting`, fewer than KEPT_PER_LINK of them exist,
   * settled or not, until a person here adopts them.
   */
  const underLinkCaps = (caller: Caller, options: { except?: ThreadId; starting: boolean }) => {
    if (!fenced(caller)) return Effect.void;
    const { origin } = caller;
    return threads.getShellSnapshot().pipe(
      Effect.mapError(failure),
      Effect.flatMap((snapshot) => {
        const started = [...snapshot.threads, ...snapshot.archivedThreads].filter(
          (shell) =>
            shell.linkOrigin?.sessionId === origin.link && linkOriginIsFenced(shell.linkOrigin),
        );
        if (options.starting && started.length >= KEPT_PER_LINK) {
          return refuse(
            `${KEPT_PER_LINK} threads started through ${origin.label}'s link are kept on the machine this ran on, settled ones included, so nothing was started. Its owner can delete them there.`,
          );
        }
        return started.filter(
          (shell) =>
            shell.id !== options.except && IN_PROGRESS.has(ThreadRead.listItem(shell).status),
        ).length >= RUNNING_PER_LINK
          ? refuse(
              `${RUNNING_PER_LINK} threads started through ${origin.label}'s link are running on the machine this ran on, so nothing was started. Wait for one to finish.`,
            )
          : Effect.void;
      }),
    );
  };
  /** The real folder, when it and its spelling are inside a folder threads.linkFolders lists. */
  const linkFolder = (folder: string) =>
    Effect.gen(function* () {
      const listed = (yield* linkFolders).filter((entry) => NodePath.isAbsolute(entry));
      const realListed = listed.flatMap(realOrNothing);
      if (
        !NodePath.isAbsolute(folder) ||
        !insideAny(NodePath.resolve(folder), [
          ...listed.map((entry) => NodePath.resolve(entry)),
          ...realListed,
        ])
      ) {
        return yield* notListed(folder);
      }
      const real = yield* realFolder(folder).pipe(Effect.catch(() => notListed(folder)));
      return insideAny(real, realListed) ? real : yield* notListed(folder);
    });
  /** The real folder, when it is in a Git repository whose root is inside a listed folder too. */
  const linkRepository = (folder: string) =>
    Effect.gen(function* () {
      const real = yield* linkFolder(folder);
      const root = yield* workspaces.repositoryRoot(real).pipe(Effect.orElseSucceed(() => null));
      const realRoot = root === null ? undefined : realOrNothing(root)[0];
      return realRoot !== undefined &&
        insideAny(realRoot, (yield* linkFolders).flatMap(realOrNothing))
        ? real
        : yield* notListed(folder);
    });
  /**
   * Work from a link below full access starts threads only in a worktree of a repository whose
   * root is inside a listed folder, from one of its local branches. Every way the folder can fail
   * the list gets one refusal, which names only the folder as given.
   */
  const linkWorkspace = (folder: string, workspace: ThreadWorkspaces.Workspace | undefined) =>
    Effect.gen(function* () {
      const real = yield* linkRepository(folder);
      if (workspace?.type === "folder") {
        return yield* refuse(
          "Work from a link always gets its own worktree: leave out workspace, or pass worktree.",
        );
      }
      if (workspace?.fromRemote === true) {
        return yield* refuse("Work from a link can't fetch from a remote: leave out fromRemote.");
      }
      const base = workspace?.baseBranch;
      if (base !== undefined && !(yield* workspaces.hasLocalBranch(real, base))) {
        return yield* refuse(
          `Work from a link starts only from a local branch, and ${base} isn't one in ${folder}.`,
        );
      }
      return {
        folder: real,
        workspace: {
          type: "worktree",
          ...(base === undefined ? {} : { baseBranch: `refs/heads/${base}` }),
        } satisfies ThreadWorkspaces.Workspace,
      };
    });
  /**
   * Whether work comes from an automation or a bot, or from a thread one of them drives. `said` is
   * what the sender says: a link, or an extension acting for a person, hides who started it.
   */
  const isUnattended = (caller: Caller, said?: boolean) =>
    Effect.gen(function* () {
      if (said ?? (caller.who === "automation" || caller.who === "bot")) return true;
      let threadId = caller.thread === undefined ? null : ThreadId.make(caller.thread);
      while (threadId !== null) {
        if (yield* unattended.has(threadId)) return true;
        threadId = yield* threadRecord(threadId).pipe(
          Effect.map(({ lineage }) =>
            lineage.relationshipToParent === "subagent" ? lineage.parentThreadId : null,
          ),
          Effect.orElseSucceed(() => null),
        );
      }
      return false;
    });
  /** The agent a model choice names, when threads.providers lists it as available with that model. */
  const checkModel = (selection: ModelSelection, caller: Caller, said?: boolean) =>
    Effect.gen(function* () {
      yield* agents.checked(selection.instanceId);
      const listed = yield* agents.list;
      const refused = Provider.refusesUnattended(
        yield* isUnattended(caller, said),
        listed.find(({ id }) => id === selection.instanceId),
      );
      if (refused !== undefined) return yield* refuse(refused);
      const agent = listed.find(
        (descriptor) => descriptor.id === selection.instanceId && descriptor.available,
      );
      if (agent === undefined) {
        return yield* refuse(
          agents.reasonFor(selection.instanceId) ??
            `No agent named ${selection.instanceId} is available. Turn on the extension that provides it, or choose an agent from threads.providers.`,
        );
      }
      if (agent.models?.some((model) => model.slug === selection.model) === false) {
        return yield* refuse(
          `${agent.name} has no model ${selection.model}. Choose one of the models threads.providers lists for ${agent.id}.`,
        );
      }
      return agent;
    });
  /** As `ownThread`, and a thread's agent also acts on the tasks it delegated. */
  const ownThreadOrTask = (caller: Caller, threadId: ThreadId) =>
    caller.thread === undefined || caller.thread === threadId
      ? Effect.void
      : projections.getThread(threadId).pipe(
          Effect.option,
          Effect.flatMap((thread) =>
            Option.isSome(thread) && delegatedBy(caller, thread.value)
              ? Effect.void
              : ownThread(caller, threadId, true),
          ),
        );
  /**
   * The thread and every one its answer goes to: the thread that delegated it, and so on up to the
   * caller's own, and the run it is a step of. A side chat works in its thread's folder, so that
   * thread counts too.
   */
  const answersTo = (
    caller: Caller,
    thread: OrchestrationV2AppThread,
  ): Effect.Effect<ReadonlyArray<{ name: string; level: AccessLevel }>, Command.Failure> =>
    Effect.gen(function* () {
      const own = { name: `Thread ${thread.id}`, level: thread.runtimeMode };
      if (caller.thread === thread.id) return [own];
      const { lineage, workflowRun } = thread;
      if (workflowRun !== undefined && workflowRun.workflow !== caller.extension) {
        const kept = yield* ExtensionPoint.contributions(Workspaces.runs).pipe(
          Effect.provideService(Registry, registry),
        );
        const { workflow, runId } = workflowRun;
        const level = yield* (
          kept.find(({ extensionId }) => extensionId === workflow)?.implementation.levelOf(runId) ??
          Effect.undefined
        );
        return level === undefined ? [own] : [own, { name: `The run it is a step of`, level }];
      }
      const underParent = lineage.relationshipToParent === "subagent" || lineage.sideChat === true;
      if (!underParent || lineage.parentThreadId === null) return [own];
      return [own, ...(yield* answersTo(caller, yield* threadRecord(lineage.parentThreadId)))];
    });
  /** Stopping work takes no access of the thread's own, as it only ends what runs. */
  const mayStop = (caller: Caller, threadId: ThreadId) =>
    Effect.andThen(ownThreadOrTask(caller, threadId), changeable(caller, threadId));
  /**
   * Driving a thread's agent takes at least the access the thread gives it, and that of whatever
   * takes its answer. With `tasks`, a thread's agent may also drive the tasks it delegated, as
   * sending and answering do.
   */
  const mayDrive = (caller: Caller, threadId: ThreadId, doing: string, tasks = false) =>
    Effect.andThen(
      tasks ? ownThreadOrTask(caller, threadId) : ownThread(caller, threadId),
      withItsAccess(caller, threadId, doing),
    );
  const withItsAccess = (caller: Caller, threadId: ThreadId, doing: string) =>
    changeable(caller, threadId).pipe(
      Effect.tap((thread) =>
        Effect.flatMap(answersTo(caller, thread), (all) =>
          Effect.forEach(
            all,
            ({ name, level }) => atLeast(caller, level, `${name} runs at ${level}, so ${doing}`),
            { discard: true },
          ),
        ),
      ),
    );
  /**
   * Stops the thread's runs and waits, on what the orchestrator reports, until none is in progress
   * and each stopped run's checkpoint is written. Says whether there was one to stop.
   */
  const stopRuns = (thread: { readonly id: ThreadId; readonly projectId: ProjectId }) =>
    Effect.gen(function* () {
      const threadId = thread.id;
      const target = { projectId: thread.projectId, threadId };
      const asked: Array<RunId> = [];
      const inProgress = Effect.gen(function* () {
        const { runs } = yield* threads.getProjectThreadRecords(target, ["runs"], {
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        });
        const active = runs.filter(ThreadManagementService.isActiveRun);
        for (const run of active.filter((each) => !asked.includes(each.id))) {
          asked.push(run.id);
          yield* threads.interruptThread({
            projectId: thread.projectId,
            commandId: CommandId.make(newId("command")),
            threadId,
            runId: run.id,
            followRestart: true,
          });
        }
        if (active.length > 0) return true;
        if (asked.length === 0) return false;
        const stopped = yield* threads.getProjectThreadRecords(target, ["runs"], { runIds: asked });
        return (
          stopped.runs.some((run) => CAPTURED_AFTER.has(run.status) && run.checkpointId === null) &&
          (yield* threads.hasUnsettledCheckpointCapture(threadId))
        );
      }).pipe(Effect.mapError(failure));
      const start = yield* threads.getThreadEventSequence(threadId).pipe(Effect.mapError(failure));
      if (!(yield* inProgress)) return false;
      const ended = yield* threads
        .streamStoredEventsFrom({ threadId, afterSequence: start, eventType: "run.updated" })
        .pipe(
          Stream.mapError(failure),
          Stream.mapEffect(() => inProgress),
          Stream.filter((running) => !running),
          Stream.runHead,
          Effect.timeoutOption(`${DELETE_WAIT_SECONDS} seconds`),
          Effect.map(Option.flatten),
        );
      if (Option.isNone(ended)) {
        return yield* refuse(
          `Thread ${threadId} was asked to stop, but its run has not ended after ${DELETE_WAIT_SECONDS} seconds, so the thread is kept. Stop it with threads.interrupt, then delete it once it has ended.`,
        );
      }
      return true;
    });
  /** The thread's side chats; a side chat has none of its own. */
  const listSideChats = (threadId: ThreadId) =>
    projections.listLiveNestedThreads(threadId).pipe(
      Effect.flatMap((nested) =>
        Effect.forEach(
          nested.filter((each) => each.parentThreadId === threadId),
          (each) => threads.getThreadShell(each.threadId),
        ),
      ),
      Effect.mapError(failure),
      Effect.map((children) =>
        children.flatMap((child) => (child?.lineage.sideChat === true ? [child] : [])),
      ),
    );
  /** Holds a thread's access mode still, so a side chat of it never starts or rises above it. */
  const modes = yield* KeyedLock.make<ThreadId>();
  /** A thread, and for a side chat the thread whose folder it works in, reads only once it moved. */
  const staysHere = (thread: OrchestrationV2AppThread, doing: string) =>
    notMoved(thread, doing).pipe(
      Effect.andThen(
        thread.lineage.sideChat === true && thread.lineage.parentThreadId !== null
          ? Effect.flatMap(threadRecord(thread.lineage.parentThreadId), (parent) =>
              notMoved(parent, doing),
            )
          : Effect.void,
      ),
    );
  /**
   * Every task below the thread: the tasks it and its side chats delegated, theirs, and so on,
   * nearest first.
   */
  const tasksBelow = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const below: Array<ThreadId> = [];
      let parents: ReadonlyArray<ThreadId> = [
        threadId,
        ...(yield* listSideChats(threadId)).map((chat) => chat.id),
      ];
      const seen = new Set<string>(parents);
      while (parents.length > 0) {
        const children = yield* Effect.forEach(parents, (parentId) =>
          threads.listAppOwnedChildThreadIds(parentId).pipe(Effect.mapError(failure)),
        );
        parents = children.flat().filter((childId) => !seen.has(childId));
        for (const childId of parents) seen.add(childId);
        below.push(...parents);
      }
      return below;
    });
  /**
   * The worktrees of their own that the tasks a thread delegated work in, and their tasks in
   * turn, planned for removal with the thread, so each one's loss is checked before anything is
   * touched.
   */
  const delegatedWorktrees = (
    thread: { readonly id: ThreadId; readonly worktreePath: string | null },
    discardChanges: boolean,
  ) =>
    Effect.gen(function* () {
      const planned: Array<{
        readonly child: OrchestrationV2AppThread;
        readonly plan: ThreadWorkspaces.PlannedRemoval;
      }> = [];
      const losses: Array<string> = [];
      const folders = new Set(thread.worktreePath === null ? [] : [thread.worktreePath]);
      for (const childId of yield* tasksBelow(thread.id)) {
        const child = yield* threadRecord(childId);
        if (
          child.deletedAt !== null ||
          child.worktreePath === null ||
          folders.has(child.worktreePath) ||
          !(yield* workspaces.ownsWorktree(child))
        ) {
          continue;
        }
        folders.add(child.worktreePath);
        const plan = yield* workspaces
          .planRemoval({ threadId: childId, discardChanges })
          .pipe(Effect.result);
        if (plan._tag === "Success") planned.push({ child, plan: plan.success });
        else losses.push(`Subagent ${childId}. ${plan.failure.message}`);
      }
      return { planned, losses };
    });
  /** Stopping a thread stops the tasks it delegated, and theirs, as upstream's Stop does. */
  const stopTasks = (threadId: ThreadId, reason: string | undefined) =>
    threads
      .stopDelegatedTasks({
        threadId,
        commandId: CommandId.make(newId("command")),
        reason: reason ?? "Its parent was stopped.",
      })
      .pipe(Effect.mapError(failure));
  const dispatch = (command: Parameters<typeof threads.dispatch>[0]) =>
    threads.dispatch(command).pipe(
      Effect.map(({ sequence }) => ({ sequence })),
      Effect.mapError(failure),
    );

  const creating = yield* KeyedLock.make<ThreadId>();

  /** What `threads.create` answered when it made this thread, for a caller that lost the reply. */
  const alreadyCreated = (threadId: ThreadId, commandId: CommandId, caller: Caller) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse("The thread this request started no longer exists.");
      }
      const { sequence } = yield* dispatch({
        type: "thread.create",
        ...provenance(caller),
        commandId,
        threadId,
        projectId: shell.projectId,
        title: shell.title,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        branch: shell.branch,
        worktreePath: shell.worktreePath,
      });
      return {
        threadId,
        sequence,
        worktreePath: shell.worktreePath,
        branch: shell.branch,
        agentFolder: yield* workspaces.agentFolder(shell).pipe(Effect.mapError(explain)),
        submodules: null,
      };
    });

  const create = (
    input: typeof Create.input.Type,
    caller: Caller,
    ids: { readonly threadId: ThreadId; readonly commandId: CommandId },
  ) =>
    Effect.gen(function* () {
      yield* atLeast(caller, input.accessMode, `Starting a thread at ${input.accessMode}`);
      const owner = yield* ownerFor(caller, input.owner);
      yield* checkModel(input.modelSelection, caller, input.unattended);
      if (input.folder === null && fenced(caller)) {
        return yield* refuse("Work from a link needs a repository listed in threads.linkFolders.");
      }
      const { folder, workspace } =
        input.folder === null
          ? input
          : fenced(caller)
            ? yield* linkWorkspace(input.folder, input.workspace)
            : { folder: yield* realFolder(input.folder), workspace: input.workspace };
      // A bot's own thread works in its memory.
      if (folder !== null && owner === undefined && caller.level !== "full-access") {
        if (isPrivate(folder)) return yield* refuse(Folders.PRIVATE);
      }
      yield* underLinkCaps(caller, { starting: true });
      const { groupId } = input;
      if (groupId !== undefined) {
        if (owner) return yield* refuse("A step of a run cannot join a thread group.");
        yield* groups.forCreate(caller, groupId);
      }
      const { threadId, commandId } = ids;
      const prepared = yield* workspaces
        .prepare({ folder, workspace })
        .pipe(Effect.mapError(explain));
      const start = (group?: ThreadGroup) =>
        dispatch({
          type: "thread.create",
          ...(group === undefined ? {} : { group }),
          ...provenance(caller),
          commandId,
          threadId,
          projectId: prepared.projectId,
          title: input.title ?? TrimmedNonEmptyString.make("New thread"),
          modelSelection: input.modelSelection,
          runtimeMode: input.accessMode,
          interactionMode: "default",
          branch: prepared.branch,
          worktreePath: prepared.worktreePath,
          ...stamp(caller),
          ...(owner === undefined
            ? {}
            : {
                workflowRun: {
                  environmentId: machine,
                  workflow: TrimmedNonEmptyString.make(owner.extension),
                  runId: TrimmedNonEmptyString.make(owner.reference),
                  step: TrimmedNonEmptyString.make(owner.reference),
                },
              }),
        });
      const { sequence } = yield* (
        groupId === undefined
          ? start()
          : groups.forCreate(caller, groupId).pipe(Effect.flatMap(start), groups.withLock)
      ).pipe(Effect.onError(() => workspaces.discard({ folder, prepared })));
      return {
        threadId,
        sequence,
        worktreePath: prepared.worktreePath,
        branch: prepared.branch,
        agentFolder: prepared.agentFolder,
        submodules: prepared.submodules,
      };
    }).pipe(Effect.scoped, withoutHooksFor(caller));

  /** Starts a thread here as `caller`; the same requestId and input give the same thread. */
  const startThread = (input: typeof CreateInput.Type, caller: Caller) =>
    Effect.tap(startOnce(input, caller), ({ threadId }) =>
      Effect.andThen(
        starts.remember(threadId, caller, input),
        Effect.when(unattended.set(threadId), isUnattended(caller, input.unattended)),
      ),
    );

  const startOnce = (input: typeof CreateInput.Type, caller: Caller) => {
    const { requestId, unattended: _, ...asked } = input;
    if (requestId === undefined) {
      return create(input, caller, {
        threadId: ThreadId.make(newId("thread")),
        commandId: CommandId.make(newId("command")),
      });
    }
    const id = digest("create", ownerOf(caller), requestId);
    const ids = {
      threadId: ThreadId.make(`thread:${id}`),
      commandId: CommandId.make(`create:${id}:${digest(JSON.stringify(asked))}`),
    };
    return creating.withLock(
      ids.threadId,
      Effect.gen(function* () {
        if (yield* threads.hasReceipt(ids.commandId)) {
          return yield* alreadyCreated(ids.threadId, ids.commandId, caller);
        }
        const other = yield* threads.getThreadShell(ids.threadId).pipe(Effect.mapError(failure));
        if (other !== null) {
          return yield* refuse(
            "This requestId already started a thread from different input. Use a new requestId for another thread.",
          );
        }
        return yield* create(input, caller, ids);
      }),
    );
  };
  yield* Command.handle(Create, startThread);

  /** How many threads here have a run in progress. */
  const runningCount = threads.getShellSnapshot().pipe(
    Effect.mapError(failure),
    Effect.map(
      (snapshot) =>
        snapshot.threads.filter((shell) => IN_PROGRESS.has(ThreadRead.listItem(shell).status))
          .length,
    ),
  );

  const recorded = (threadId: ThreadId, messageId: MessageId) =>
    threads.getMessagesById(threadId, [messageId]).pipe(
      Effect.map((messages) => messages.has(messageId)),
      Effect.mapError(failure),
    );

  const startedBy = (caller: Caller, threadId: ThreadId) =>
    caller.thread === undefined
      ? Effect.succeed(false)
      : Effect.map(starts.by(threadId), (by) => by === caller.thread);

  /** The agent that started a thread sends its first message, and may retry that one. */
  const opens = (caller: Caller, threadId: ThreadId, messageId: string | undefined) =>
    Effect.gen(function* () {
      if (!(yield* startedBy(caller, threadId))) return false;
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell?.latestRunId === null) return true;
      return (
        messageId !== undefined && (yield* recorded(threadId, storedMessageId(threadId, messageId)))
      );
    });

  yield* Command.handle(CheckSend, (input, caller) =>
    Effect.gen(function* () {
      const { threadId } = input;
      if (!(yield* startedBy(caller, threadId))) yield* ownThreadOrTask(caller, threadId);
      const thread = yield* changeable(caller, threadId);
      if (thread.deletedAt !== null) return yield* refuse("This thread no longer exists.");
      const messageId = storedMessageId(threadId, input.messageId);
      return { messageId, recorded: yield* recorded(threadId, messageId) };
    }),
  );

  /** Sends to a thread the caller was already found to drive. */
  const deliver = (
    caller: Caller,
    thread: Pick<OrchestrationV2AppThread, "id" | "projectId" | "modelSelection">,
    input: Omit<typeof Send.input.Type, "threadId">,
  ) =>
    Effect.gen(function* () {
      const threadId = thread.id;
      const fromUnattended = yield* isUnattended(caller, input.unattended);
      if (input.modelSelection !== undefined) {
        yield* checkModel(input.modelSelection, caller, input.unattended);
      } else {
        const { instanceId } = thread.modelSelection;
        yield* agents.checked(instanceId);
        const refused = Provider.refusesUnattended(
          fromUnattended,
          (yield* agents.list).find(({ id }) => id === instanceId),
        );
        if (refused !== undefined) return yield* refuse(refused);
      }
      const { messageId, commandId } =
        input.messageId === undefined
          ? {
              messageId: MessageId.make(newId("message")),
              commandId: CommandId.make(newId("command")),
            }
          : {
              messageId: storedMessageId(threadId, input.messageId),
              commandId: CommandId.make(
                `send:${digest(threadId, input.messageId, JSON.stringify([input.text, input.mode ?? "auto", input.modelSelection ?? null, ...(input.attachments ?? [])]), ...(input.outputSchema === undefined ? [] : [JSON.stringify(input.outputSchema)]), ...(input.instructions === undefined ? [] : [`instructions:${input.instructions}`]))}`,
              ),
            };
      const resent = input.messageId !== undefined && (yield* threads.hasReceipt(commandId));
      if (input.messageId !== undefined && !resent && (yield* recorded(threadId, messageId))) {
        return yield* refuse(
          `The messageId ${input.messageId} was already used for another message in thread ${threadId}. Send this one with a new messageId.`,
        );
      }
      const attachments = resent
        ? []
        : yield* uploads
            .finished(ownerOf(caller), input.attachments ?? [])
            .pipe(Effect.mapError(failure));
      yield* titleLabels;
      const sending = {
        projectId: thread.projectId,
        commandId,
        threadId,
        messageId,
        ...(caller.thread === undefined ? {} : { senderThreadId: ThreadId.make(caller.thread) }),
        text: input.text,
        attachments: [],
        titleSeed: deriveThreadTitleSeed({
          text: linkNamesToPlainText(input.text),
          attachments,
        }),
        ...(input.instructions === undefined
          ? {}
          : { context: instructionsContext(input.instructions) }),
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        mode: input.mode ?? "auto",
        ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
        ...provenance(caller),
      };
      if (fromUnattended) yield* unattended.set(threadId);
      else if (sending.createdBy === "user") yield* unattended.clear(threadId);
      const sent = yield* (
        attachments.length === 0
          ? threads.sendToThread(sending)
          : uploads.send(attachments, sending)
      ).pipe(
        Effect.mapError((cause) =>
          cause instanceof ThreadManagementService.ThreadManagementThreadNotFoundError
            ? new Command.Failure({
                reason: "This thread no longer exists. Start a new thread to send your message.",
              })
            : failure(cause),
        ),
      );
      return {
        threadId,
        messageId,
        runId: sent.run.id,
        status: sent.run.status,
        delivery: sent.delivery,
        sequence: sent.dispatch.sequence,
      };
    });

  yield* Command.handle(Send, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* (yield* opens(caller, threadId, input.messageId))
        ? withItsAccess(caller, threadId, "sending to it")
        : mayDrive(caller, threadId, "sending to it", true);
      yield* staysHere(thread, "sending to it");
      if (
        input.instructions !== undefined &&
        (caller.who !== "person" || caller.thread !== undefined || caller.origin !== undefined)
      ) {
        return yield* refuse(
          "Only the app sends instructions apart from a message. Put them in text.",
        );
      }
      yield* underLinkCaps(caller, { except: threadId, starting: false });
      return yield* deliver(caller, thread, input);
    }),
  );

  yield* Command.handle(SubmitOutput, ({ json }, caller) =>
    Effect.gen(function* () {
      if (caller.thread === undefined) {
        return yield* refuse(
          "Only a thread's own agent submits its run's result, from the turn that was asked for it.",
        );
      }
      if (json.length > MAX_OUTPUT_CHARS) {
        return yield* refuse(
          `The result is ${json.length} characters, and a run's result can be at most ${MAX_OUTPUT_CHARS}. Write a larger result to a file and return its path.`,
        );
      }
      const threadId = ThreadId.make(caller.thread);
      yield* changeable(caller, threadId);
      return yield* threads
        .submitRunOutput({ threadId, commandId: CommandId.make(newId("command")), json })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new Command.Failure({ reason: rejectionText(error) })
              : failure(error),
          ),
        );
    }),
  );

  /**
   * A message sent to an idle thread waits as a queued run until the queue starts it, so a Stop
   * that finds nothing running yet holds that run, as upstream's Stop (`thread.stop`) does. It
   * also ends the commands and monitors the last run left in the background.
   */
  const stopIdle = (projectId: ProjectId, threadId: ThreadId, reason: string | undefined) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      const { runs } = yield* threads
        .getProjectThreadRecords({ projectId, threadId }, ["runs"], { runStatuses: ["queued"] })
        .pipe(Effect.mapError(failure));
      const starting = runs.find((run) => run.status === "queued" && run.queueHeld !== true);
      const stopped =
        starting?.id ?? (shell?.pendingBackgroundTasks?.length ? shell.latestRunId : null);
      if (stopped === null) return { threadId, runId: null, status: "no_active_run" } as const;
      yield* dispatch({
        type: "thread.stop",
        commandId: CommandId.make(newId("command")),
        threadId,
        ...(reason === undefined ? {} : { reason }),
        stopDelegatedTasks: false,
      });
      return { threadId, runId: stopped, status: "interrupt_requested" } as const;
    });

  yield* Command.handle(Interrupt, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayStop(caller, threadId);
      if (input.reason !== undefined) {
        yield* mayDrive(caller, threadId, "giving its agent a reason", true);
      }
      if (input.followRestart && (input.runId === undefined || input.holdQueue)) {
        return yield* refuse("Use followRestart with runId and without holdQueue.");
      }
      if (input.holdQueue === true) {
        const { runs } = yield* threads
          .getProjectThreadRecords({ projectId: thread.projectId, threadId }, ["runs"], {
            runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
          })
          .pipe(Effect.mapError(failure));
        const active = runs.find(
          (run) =>
            ThreadManagementService.isActiveRun(run) &&
            (input.runId === undefined || run.id === input.runId),
        );
        if (active === undefined) return yield* stopIdle(thread.projectId, threadId, input.reason);
        yield* dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(newId("command")),
          threadId,
          runId: active.id,
          holdQueue: true,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        });
        return { threadId, runId: active.id, status: "interrupt_requested" } as const;
      }
      const result = yield* threads
        .interruptThread({
          projectId: thread.projectId,
          commandId: CommandId.make(newId("command")),
          threadId,
          ...(input.runId === undefined
            ? {}
            : { runId: input.runId, followRestart: input.followRestart === true }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        })
        .pipe(Effect.mapError(failure));
      switch (result.type) {
        case "no_active_run":
          return input.runId === undefined
            ? yield* stopIdle(thread.projectId, threadId, input.reason)
            : ({ threadId, runId: null, status: "no_active_run" } as const);
        case "already_terminal":
          return { threadId, runId: result.run.id, status: result.run.status };
        case "interrupt_requested":
          return { threadId, runId: result.run.id, status: "interrupt_requested" } as const;
      }
    }).pipe(
      Effect.tap(({ threadId }) =>
        input.runId === undefined ? stopTasks(threadId, input.reason) : Effect.void,
      ),
    ),
  );

  yield* Command.handle(Respond, ({ threadId: named, ...input }, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, named);
      const thread = yield* caller.thread === threadId
        ? refuse(`An agent cannot answer its own thread's requests; the person using Unblock does.`)
        : mayDrive(caller, threadId, "answering its requests", true);
      yield* staysHere(thread, "answering its requests");
      if (caller.thread !== undefined) {
        const request = yield* projections
          .getRuntimeRequest(threadId, input.requestId)
          .pipe(Effect.mapError(failure));
        if (request?.kind !== "user_input") {
          return yield* refuse(
            "An agent answers only the questions of a task it delegated, never an approval; the person using Unblock approves it.",
          );
        }
      }
      return yield* dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(newId("command")),
        threadId,
        ...input,
      });
    }),
  );

  yield* Command.handle(
    List,
    (
      {
        settled,
        cursor,
        limit = ThreadRead.DEFAULT_LIST_LIMIT,
        owner,
        waitingForPerson,
        forksOf,
        sideChatsOf,
        issue,
        pullRequest,
        group,
        tag,
      },
      caller,
    ) =>
      Effect.gen(function* () {
        const after = cursor === undefined ? undefined : ThreadRead.decodeListCursor(cursor);
        if (after === null) return yield* refuse("That cursor is not one threads.list gave.");
        const page = yield* listThreadPage({
          settled:
            settled ??
            (sideChatsOf === undefined &&
            issue === undefined &&
            pullRequest === undefined &&
            group === undefined &&
            tag === undefined
              ? false
              : undefined),
          after,
          limit,
          ...(owner === undefined ? {} : { owner }),
          ...(waitingForPerson === undefined ? {} : { waitingForPerson }),
          ...(forksOf === undefined ? {} : { forksOf }),
          ...(sideChatsOf === undefined ? {} : { sideChatsOf }),
          ...(issue === undefined ? {} : { issue }),
          ...(pullRequest === undefined ? {} : { pullRequest }),
          ...(group === undefined ? {} : { group }),
          ...(tag === undefined ? {} : { tag }),
          overLimitedLink: fenced(caller),
        }).pipe(Effect.mapError(failure));
        const last = page.threads.at(-1);
        return {
          threads: page.threads.map((shell) => ThreadRead.listItem(Fence.asReadBy(caller, shell))),
          nextCursor: page.more && last !== undefined ? ThreadRead.encodeListCursor(last) : null,
          total: page.total,
        };
      }),
  );

  yield* Command.handle(Status, () =>
    Effect.gen(function* () {
      let runsInProgress = 0;
      let waitingForInput = 0;
      for (const kind of [{}, { sideChatsOf: "any" }] as const) {
        let after: ReturnType<typeof ThreadRead.listPosition> | undefined;
        while (true) {
          const page = yield* listThreadPage({
            settled: false,
            after,
            limit: STATUS_PAGE,
            ...kind,
          });
          for (const shell of page.threads) {
            if (IN_PROGRESS.has(ThreadRead.threadStatus(shell))) runsInProgress += 1;
            if (shell.pendingRuntimeRequest !== null) waitingForInput += 1;
          }
          const last = page.threads.at(-1);
          if (!page.more || last === undefined) break;
          after = ThreadRead.listPosition(last);
        }
      }
      const steps = yield* listThreadPage({
        settled: false,
        after: undefined,
        limit: 1,
        owner: {},
      });
      return { runsInProgress, waitingForInput, steps: steps.total };
    }).pipe(Effect.mapError(failure)),
  );

  yield* Command.handle(Read, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const stored = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (stored === null || stored.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const shell = Fence.asReadBy(caller, stored);
      const runLimit = input.runLimit ?? ThreadRead.DEFAULT_RUN_LIMIT;
      const target = { projectId: shell.projectId, threadId };
      const [records, runCount, tasks] = yield* Effect.all([
        threads.getProjectThreadRecords(target, ["runs", "runtimeRequests"], {
          latestRunLimit: runLimit,
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
          runtimeRequestStatuses: ["pending"],
        }),
        threads.getRunCount(threadId),
        TaskList.ofThread(threadId, ThreadRead.THREAD_TASKS_SHOWN),
      ]).pipe(Effect.mapError(failure));
      const { providerTurns } = yield* threads
        .getProjectThreadRecords(target, ["providerTurns"], {
          providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
        })
        .pipe(Effect.mapError(failure));
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const timeline = yield* threads
        .getTimelinePage(threadId, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit: input.limit ?? ThreadRead.DEFAULT_READ_LIMIT,
          view: input.view ?? "messages",
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(failure));
      const messageIds = Map.groupBy(
        timeline.items.flatMap((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? [{ threadId: row.sourceThreadId, messageId: row.item.messageId }]
            : [],
        ),
        (entry) => entry.threadId,
      );
      const messages = yield* Effect.forEach(
        messageIds,
        ([source, entries]) =>
          threads
            .getThreadRecords(source, ["messages"], {
              messageIds: entries.map((entry) => entry.messageId),
            })
            .pipe(Effect.map((found) => found.messages)),
        { concurrency: 1 },
      ).pipe(Effect.mapError(failure));
      const agentFolder = yield* workspaces.agentFolder(shell).pipe(Effect.mapError(explain));
      return ThreadRead.readPage({
        thread: ThreadRead.threadDetail({
          shell,
          agentFolder,
          runCount,
          pendingRequestIds: records.runtimeRequests
            .filter((request) => request.status === "pending")
            .map((request) => request.id),
          tasks,
        }),
        recentRuns: records.runs
          .toSorted((left, right) => right.ordinal - left.ordinal)
          .slice(0, runLimit)
          .map((run) => ThreadRead.threadRun(providerTurns, run)),
        rows: timeline.items,
        hasMore: timeline.hasMore,
        hasEarlier: timeline.hasEarlier,
        newestFirst,
        maxChars: input.maxCharsPerItem ?? ThreadRead.DEFAULT_ITEM_MAX_CHARS,
        ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        messages: new Map(messages.flat().map((message) => [message.id, message])),
      });
    }),
  );

  yield* Command.handle(
    Wait,
    ({ threadId, timeoutSeconds, afterSequence, runId, untilDelegatedWorkSettled }, caller) =>
      Effect.gen(function* () {
        if (caller.thread === threadId) {
          return yield* refuse(
            "A thread's agent cannot wait on its own thread: its run would not end while it waits. End your turn instead.",
          );
        }
        const sequenceNow = threads.getThreadEventSequence(threadId).pipe(Effect.mapError(failure));
        const shellNow = threads.getThreadShell(threadId).pipe(
          Effect.mapError(failure),
          Effect.flatMap((shell) =>
            shell === null || shell.deletedAt !== null
              ? refuse(`There is no thread ${threadId}.`)
              : Effect.succeed(shell),
          ),
        );
        const start = yield* sequenceNow;
        const first = yield* shellNow;
        const seconds = Math.min(WAIT_MAX_SECONDS, timeoutSeconds ?? WAIT_DEFAULT_SECONDS);
        const startedAt = yield* Clock.currentTimeMillis;
        const pendingOf = (shell: OrchestrationV2ThreadShell) =>
          ThreadRead.listItem(shell).waitingForInput
            ? Effect.map(
                threads
                  .getProjectThreadRecords(
                    { projectId: shell.projectId, threadId },
                    ["runtimeRequests"],
                    { runtimeRequestStatuses: ["pending"] },
                  )
                  .pipe(Effect.mapError(failure)),
                (records) =>
                  records.runtimeRequests
                    .filter((request) => request.status === "pending")
                    .map((request) => request.id),
              )
            : Effect.succeed([]);
        if (runId !== undefined) {
          const followed = yield* threads
            .waitForThread({
              projectId: first.projectId,
              threadId,
              runId,
              timeoutMs: seconds * 1000,
              ...(untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled } : {}),
            })
            .pipe(Effect.mapError(failure));
          const shell = yield* shellNow;
          const sequence = yield* sequenceNow;
          const item = ThreadRead.listItem(shell);
          const run = followed.timedOut ? null : (followed.resultRun ?? followed.run);
          const output = run === null ? {} : ThreadRead.outputOf(run);
          return {
            threadId,
            status: item.status,
            timedOut: run === null,
            runId: item.latestRunId,
            pendingRequestIds: yield* pendingOf(shell),
            sequence,
            next:
              run === null
                ? `Run ${runId} has not ended. Call threads.wait again with runId ${runId}.`
                : nextAfterWait({ ...item, ...output, timedOut: false, sequence }),
            ...(item.move === undefined ? {} : { move: item.move }),
            ...output,
            ...(run === null ? {} : { resultRun: { runId: run.id, status: run.status } }),
          };
        }
        const waited =
          doneWaiting(first) && changedAfter(afterSequence, start)
            ? Option.some(first)
            : yield* Stream.mergeAll(
                (
                  [
                    "run.updated",
                    "runtime-request.updated",
                    "thread.deleted",
                    "thread.metadata-updated",
                  ] as const
                ).map((eventType) =>
                  threads.streamStoredEventsFrom({ threadId, afterSequence: start, eventType }),
                ),
                { concurrency: "unbounded" },
              ).pipe(
                Stream.mapError(failure),
                Stream.mapEffect(() => shellNow),
                Stream.filter(doneWaiting),
                Stream.runHead,
                Effect.timeoutOption(`${seconds} seconds`),
                Effect.map(Option.flatten),
              );
        const ended = Option.isSome(waited) ? waited.value : yield* shellNow;
        const settled =
          untilDelegatedWorkSettled === true &&
          doneWaiting(ended) &&
          !ThreadRead.listItem(ended).waitingForInput &&
          ended.latestRunId !== null
            ? yield* threads
                .waitForThread({
                  projectId: ended.projectId,
                  threadId,
                  timeoutMs: Math.max(
                    0,
                    seconds * 1000 - ((yield* Clock.currentTimeMillis) - startedAt),
                  ),
                  untilDelegatedWorkSettled: true,
                })
                .pipe(Effect.mapError(failure))
            : undefined;
        const shell = settled === undefined ? ended : yield* shellNow;
        const sequence = yield* sequenceNow;
        const item = ThreadRead.listItem(shell);
        const timedOut =
          settled?.timedOut === true ||
          !(doneWaiting(shell) && changedAfter(afterSequence, sequence));
        const latestRun =
          timedOut || item.latestRunId === null
            ? undefined
            : (yield* threads
                .getProjectThreadRecords({ projectId: shell.projectId, threadId }, ["runs"], {
                  runIds: [item.latestRunId],
                })
                .pipe(Effect.mapError(failure))).runs.find((run) => run.id === item.latestRunId);
        const output = latestRun === undefined ? {} : ThreadRead.outputOf(latestRun);
        const pendingRequestIds = yield* pendingOf(shell);
        return {
          threadId,
          status: item.status,
          timedOut,
          runId: item.latestRunId,
          pendingRequestIds,
          sequence,
          next:
            settled?.timedOut === true
              ? `The run ended, but the tasks it delegated are still working. Call threads.wait again with untilDelegatedWorkSettled and afterSequence ${sequence}.`
              : nextAfterWait({ ...item, ...output, timedOut, sequence }),
          ...(item.move === undefined ? {} : { move: item.move }),
          ...output,
          ...(settled?.resultRun === undefined
            ? {}
            : { resultRun: { runId: settled.resultRun.id, status: settled.resultRun.status } }),
        };
      }),
  );

  yield* Command.handle(Exists, ({ threadId }, caller) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) return { exists: false };
      const all = yield* answersTo(caller, yield* threadRecord(threadId));
      const accessMode = all.reduce(
        (most, { level }) => (rank(level) > rank(most) ? level : most),
        shell.runtimeMode as AccessLevel,
      );
      return { exists: true, accessMode, projectId: shell.projectId ?? undefined };
    }),
  );

  yield* Command.handle(Get, ({ threadId }, caller) =>
    Effect.gen(function* () {
      yield* threadRecord(threadId);
      const snapshot = yield* threads
        .getThreadSnapshotWindow(threadId, { rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT })
        .pipe(Effect.mapError(failure));
      const { kind: _kind, ...detail } = buildBoundedThreadStreamSnapshot({
        ...snapshot,
        projection: Fence.projectionReadBy(caller, snapshot.projection),
      });
      const agentFolder = yield* workspaces
        .agentFolder(detail.projection.thread)
        .pipe(Effect.mapError(explain));
      return {
        ...detail,
        projection: ThreadRead.projectionForClients(detail.projection),
        agentFolder,
      };
    }),
  );

  yield* Command.handle(Providers, (_, caller) =>
    Effect.map(agents.list, Provider.listFor(caller)),
  );

  yield* SdkStream.handle(ProviderChanges, (_, { caller }) =>
    agents.changes.pipe(
      Stream.map(Provider.listFor(caller)),
      Stream.zipWithIndex,
      Stream.map(([item, index]) => ({ sequence: index + 1, item })),
    ),
  );

  yield* Command.handle(Diff, ({ threadId: named, turn }, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, named);
      yield* threadRecord(threadId);
      if (turn !== undefined) {
        return yield* diffs.getTurnDiff({
          threadId,
          fromTurnCount: turn - 1,
          toTurnCount: turn,
          ignoreWhitespace: false,
        });
      }
      const latest = Math.max(0, ...(yield* turnCheckpoints(threadId)).map((entry) => entry.turn));
      return yield* diffs.getFullThreadDiff({
        threadId,
        toTurnCount: latest,
        ignoreWhitespace: false,
      });
    }).pipe(
      Effect.mapError((error) => (error instanceof Command.Failure ? error : explain(error))),
    ),
  );

  yield* Command.handle(Rollback, ({ threadId, turn, restoreFiles = true }, caller) =>
    Effect.gen(function* () {
      yield* notOwnAgent(caller, threadId, "roll back");
      const thread = yield* mayDrive(caller, threadId, "rolling it back");
      yield* notMoved(thread, "rolling it back");
      if (turn === "beforeRollback") {
        if (!restoreFiles) {
          return yield* refuse(
            "turn beforeRollback only restores files and cannot be used with restoreFiles set to false.",
          );
        }
        if (!(yield* workspaces.ownsWorktree(thread))) {
          return yield* refuse(
            `Thread ${threadId} works in its project folder, not in a worktree Unblock made for it, so its files cannot be rolled back.`,
          );
        }
        yield* workspaces.refuseWhileRunning(threadId, "rolling it back");
        for (const chat of yield* listSideChats(threadId)) {
          yield* workspaces.refuseWhileRunning(chat.id, "changing the files it shares");
          // Files are rolled back only before a side chat used a tool, so any use came after.
          const { turnItems } = yield* projections.getThreadRecords(chat.id, ["turnItems"], {
            turnItemTypes: ["command_execution", "file_change", "dynamic_tool"],
          });
          if (turnItems.length > 0) return yield* refuse(SHARED_WORKSPACE_RESTORE_MESSAGE);
        }
        return { beforeRollback: yield* workspaces.restoreBeforeRollback(threadId) };
      }
      if (restoreFiles && !(yield* workspaces.ownsWorktree(thread))) {
        return yield* refuse(
          `Thread ${threadId} works in its project folder, not in a worktree Unblock made for it, so its files cannot be rolled back.`,
        );
      }
      yield* workspaces.refuseWhileRunning(threadId, "rolling it back");
      const target = (yield* turnCheckpoints(threadId, restoreFiles)).find(
        (entry) => entry.turn === turn,
      );
      if (target === undefined) {
        return yield* refuse(`Thread ${threadId} has no checkpoint after turn ${turn}.`);
      }
      const beforeRollback = restoreFiles ? yield* workspaces.beforeRollbackRef(threadId) : "";
      const { sequence } = yield* dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make(newId("command")),
        threadId,
        scopeId: target.checkpoint.scopeId,
        checkpointId: target.checkpoint.id,
        restoreFiles,
      });
      return { sequence, beforeRollback };
    }).pipe(
      (rollback) => moves.guard([threadId], rollback),
      Effect.mapError((error) => (error instanceof Command.Failure ? error : explain(error))),
    ),
  );

  yield* Command.handle(RemoveWorktree, ({ path, discardChanges = false }, caller) =>
    Effect.gen(function* () {
      if (caller.origin !== undefined) {
        return yield* refuse(
          "Work that came through a link can't remove a worktree by its path; deleting a thread it started removes that thread's worktree.",
        );
      }
      if (caller.thread !== undefined) {
        return yield* refuse(
          "A thread's agent cannot remove a worktree by its path; the person using Unblock does.",
        );
      }
      return yield* workspaces.removeWorktreeAt({ path, discardChanges });
    }).pipe(
      Effect.mapError((error) => (error instanceof Command.Failure ? error : explain(error))),
    ),
  );

  yield* Command.handle(Worktrees, () => workspaces.worktrees.pipe(Effect.mapError(explain)));

  const prepareDelete = (
    caller: Caller,
    threadId: ThreadId,
    discardChanges: boolean,
    discardWorktree?: ThreadWorkspaces.DiscardWorktree,
  ) =>
    Effect.gen(function* () {
      yield* notOwnAgent(caller, threadId, "delete");
      const thread = yield* mayDrive(caller, threadId, "deleting it");
      const moved = thread.handoff?.state === "departed" ? thread.handoff : undefined;
      if (discardWorktree && discardChanges) {
        return yield* refuse("Pass either discardWorktree or discardChanges, not both.");
      }
      const owns = yield* workspaces.ownsWorktree(thread);
      if (discardWorktree && (!owns || moved)) {
        return yield* refuse("The checkout changed. Check the thread again before deleting it.");
      }
      const planRemoval = workspaces
        .planRemoval({ threadId, discardChanges, discardWorktree })
        .pipe(
          Effect.mapError((error) =>
            moved === undefined
              ? error
              : new Command.Failure({
                  reason: `This thread moved to ${moved.label} with its work, and deleting it here removes the copy kept here. ${error.message}`,
                }),
          ),
        );
      const owned = owns ? yield* planRemoval.pipe(Effect.result) : null;
      const { planned: tasksOwnWorktrees, losses } = yield* delegatedWorktrees(
        thread,
        discardChanges,
      );
      const refused = owned?._tag === "Failure" ? owned.failure : null;
      if (refused || losses.length) {
        const offer =
          losses.length === 0 && refused instanceof ThreadWorkspaces.ThreadWorkspaceError
            ? refused.discardWorktree
            : undefined;
        if (refused) losses.unshift(refused.message);
        return { allowed: false, reason: losses.join(" "), offer } as const;
      }
      return {
        allowed: true,
        thread,
        planRemoval,
        plan: owned?._tag === "Success" ? owned.success : null,
        tasksOwnWorktrees,
      } as const;
    });

  yield* Command.handle(CheckDelete, ({ threadId }, caller) =>
    Effect.gen(function* () {
      yield* atLeast(
        caller,
        levelNeeded[Delete.access],
        "Checking whether a thread can be deleted",
      );
      const check = yield* prepareDelete(caller, threadId, false);
      const count = (yield* listSideChats(threadId)).filter(
        (chat) => chat.latestRunId !== null,
      ).length;
      const sideChats = count === 0 ? {} : { sideChats: count };
      if (check.allowed) return { allowed: true, ...sideChats } as const;
      if (!check.offer) return { allowed: false, reason: check.reason, ...sideChats } as const;
      return {
        allowed: false,
        ...sideChats,
        reason: `This deletes the thread${count === 0 ? "" : count === 1 ? " with its side chat" : ` with its ${count} side chats`} and permanently discards uncommitted changes in ${check.offer.branch}.`,
        discardWorktree: check.offer,
      } as const;
    }).pipe(Effect.mapError(explain)),
  );

  yield* Command.handle(Delete, ({ threadId, discardChanges = false, discardWorktree }, caller) =>
    Effect.gen(function* () {
      const check = yield* prepareDelete(caller, threadId, discardChanges, discardWorktree);
      if (!check.allowed) return yield* refuse(check.reason);
      const { thread, planRemoval, plan: initial, tasksOwnWorktrees } = check;
      const chats = (yield* listSideChats(threadId)).map((chat) => chat.id);
      yield* Effect.forEach(
        [threadId, ...chats],
        (id) => stopTasks(id, "Its parent was deleted."),
        {
          discard: true,
        },
      );
      yield* Effect.forEach(tasksOwnWorktrees, ({ child }) => stopRuns(child), {
        concurrency: "unbounded",
        discard: true,
      });
      const stopped =
        initial === null
          ? []
          : yield* Effect.forEach(
              initial.family,
              (member) =>
                member === threadId
                  ? stopRuns(thread)
                  : Effect.flatMap(threadRecord(member), stopRuns),
              { concurrency: "unbounded" },
            );
      const plan = discardWorktree || stopped.includes(true) ? yield* planRemoval : initial;
      const checkpoints =
        plan === null ? yield* workspaces.checkpoints(threadId) : plan.checkpoints;
      const { sequence } = yield* dispatch({
        type: "thread.delete",
        commandId: CommandId.make(newId("command")),
        threadId,
      });
      yield* Effect.forEach([threadId, ...chats], unattended.clear, { discard: true });
      const afterDeletion = (error: { readonly message: string }) =>
        new Command.Failure({ reason: `Thread ${threadId} is deleted, but ${error.message}` });
      yield* Effect.forEach(
        tasksOwnWorktrees,
        (task) =>
          task.plan.usedBy.length === 0
            ? workspaces.remove(task.plan).pipe(Effect.mapError(afterDeletion))
            : Effect.void,
        { discard: true },
      );
      if (plan !== null && plan.usedBy.length === 0) {
        const removed = yield* workspaces.remove(plan).pipe(Effect.mapError(afterDeletion));
        return {
          threadId,
          sequence,
          checkpointRefsDeleted: removed.checkpointRefsDeleted,
          worktree: {
            worktreePath: removed.worktreePath,
            branch: removed.branch,
            removed: true,
            branchDeleted: removed.branchDeleted,
            ...(removed.branchKept === undefined ? {} : { branchKept: removed.branchKept }),
            ignoredFiles: removed.ignoredFiles,
          },
        };
      }
      const checkpointRefsDeleted =
        checkpoints === null
          ? 0
          : yield* workspaces.deleteCheckpoints(checkpoints).pipe(Effect.mapError(afterDeletion));
      if (plan === null) return { threadId, sequence, checkpointRefsDeleted, worktree: null };
      return {
        threadId,
        sequence,
        checkpointRefsDeleted,
        worktree: {
          worktreePath: plan.worktreePath,
          branch: plan.branch,
          removed: false,
          kept: `Thread ${plan.usedBy.join(", ")} works in it too, so it stays with its branch.`,
          branchDeleted: false,
        },
      };
    }).pipe(
      (deletion) =>
        Effect.flatMap(moves.family(threadId), (family) => moves.guard(family, deletion)),
      Effect.mapError((error) => (error instanceof Command.Failure ? error : explain(error))),
    ),
  );

  return {
    agents,
    startThread,
    taskDepth: starts.taskDepth,
    runningCount,
    tasksBelow,
    sideChatsOf: listSideChats,
    withModeHeld: modes.withLock,
    staysHere,
    deliver,
    threadRecord,
    mayDrive,
    mayStop,
    dispatch,
    failure,
    checkModel,
    isUnattended,
    linkFolder,
    linkRepository,
    underLinkCaps,
    moves,
  };
});
