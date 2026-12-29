// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/mcp/OrchestratorMcpService.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169: its thread read's text, paging and byte budget,
// copied by hand because the rest of that file serves tools Unblock does not have.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import {
  idleCompactionOf,
  IsoDateTime,
  latestProviderTurnForAttempt,
  NodeId,
  NonNegativeInt,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  OrchestratorMcpThreadRun,
  OrchestratorMcpThreadTimelineItem,
  ProviderInstanceId,
  PullRequestState,
  RunId,
  RuntimeMode,
  RuntimeRequestId,
  ThreadGroup,
  ThreadId,
  ThreadIssueLinkSource,
  type ThreadPullRequestLink,
} from "@unblock/orchestration-contracts";
import { assistantCitationsToPlainText } from "@unblock/orchestration-shared/assistantCitations";
import {
  threadPullRequestUpdatedAtMs,
  visibleThreadPullRequests,
} from "@unblock/orchestration-shared/threadPullRequests";
import type { ThreadListPosition } from "@unblock/orchestration/host/thread-list-page";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const DEFAULT_LIST_LIMIT = 10;
export const DEFAULT_READ_LIMIT = 10;
export const DEFAULT_RUN_LIMIT = 10;
export const DEFAULT_ITEM_MAX_CHARS = 500;
/** Claude Code saves MCP results over about 25k tokens to a file instead of showing them. */
export const RESULT_MAX_BYTES = 30_000;

const OLDER_NOTE = "Older items: read again with `beforePosition` set to `earlierPosition`.";
const NEWER_NOTE = "Newer items: read again with `afterPosition` set to `nextPosition`.";
const runsLeftOutNote = (count: number) =>
  `The ${count} oldest of the recent runs are left out to fit.`;
const OUTPUT_LEFT_OUT_NOTE = "The newest run's output is left out to fit: threads.wait gives it.";
const TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset` set to its `nextTextOffset`.";

export const ThreadMove = Schema.Struct({
  state: Schema.Literals(["departing", "departed", "failed"]),
  machine: Schema.String.annotate({ description: "The link the thread moves, or moved, over." }),
  threadId: Schema.optional(
    ThreadId.annotate({ description: "The thread it continues as there, once departed." }),
  ),
  error: Schema.optional(Schema.String),
});
export type ThreadMove = typeof ThreadMove.Type;

/** Where a thread's move stands, for a list or a read; nothing while it has none. */
export const moveOf = (
  handoff: OrchestrationV2ThreadShell["handoff"] | null,
): ThreadMove | undefined => {
  switch (handoff?.state) {
    case "departing":
      return { state: "departing", machine: handoff.label };
    case "departed":
      return { state: "departed", machine: handoff.label, threadId: handoff.threadId };
    case "failed":
      return { state: "failed", machine: handoff.label, error: handoff.lastError };
    default:
      return undefined;
  }
};

export const ThreadPullRequest = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: NonNegativeInt,
  url: Schema.String,
  state: Schema.NullOr(PullRequestState).annotate({
    description: "Null until the pull request has been read.",
  }),
  title: Schema.NullOr(Schema.String),
  isDraft: Schema.Boolean,
  watching: Schema.optional(
    Schema.Literal(true).annotate({ description: "The thread watches it; absent when not." }),
  ),
  others: Schema.optional(
    Schema.Int.annotate({
      description:
        "How many more pull requests the thread is tied to; threads.pullRequests lists them.",
    }),
  ),
});
export type ThreadPullRequest = typeof ThreadPullRequest.Type;

/**
 * The pull request a thread shows: its most recently updated link, or the
 * one its branch has when nothing is linked.
 */
export const pullRequestOf = (
  shell: Pick<OrchestrationV2ThreadShell, "pullRequests" | "branchPullRequest">,
): ThreadPullRequest | undefined => {
  const links = visibleThreadPullRequests(shell.pullRequests ?? []);
  const newest = links.reduce<ThreadPullRequestLink | undefined>(
    (current, link) =>
      current === undefined ||
      threadPullRequestUpdatedAtMs(link) >= threadPullRequestUpdatedAtMs(current)
        ? link
        : current,
    undefined,
  );
  if (newest !== undefined) {
    return {
      host: newest.host,
      repository: newest.repository,
      number: newest.number,
      url: newest.url,
      state: newest.snapshot?.state ?? null,
      title: newest.snapshot?.title ?? null,
      isDraft: newest.snapshot?.isDraft ?? false,
      ...(newest.watch === undefined ? {} : { watching: true as const }),
      ...(links.length > 1 ? { others: links.length - 1 } : {}),
    };
  }
  const branch = shell.branchPullRequest;
  if (branch == null) return undefined;
  return {
    host: URL.parse(branch.url)?.hostname ?? "",
    repository: branch.repository,
    number: branch.number,
    url: branch.url,
    state: null,
    title: null,
    isDraft: false,
  };
};

export const ThreadIssue = Schema.Struct({
  tracker: Schema.String,
  host: Schema.String,
  scope: Schema.String,
  key: Schema.String,
  url: Schema.String,
  displayKey: Schema.String,
  title: Schema.String.annotate({ description: "As the tracker named it when it was linked." }),
  source: ThreadIssueLinkSource,
});
export type ThreadIssue = typeof ThreadIssue.Type;

/** The issues linked to a thread, oldest link first; nothing while it has none. */
export const issuesOf = (
  shell: Pick<OrchestrationV2ThreadShell, "issues">,
): ReadonlyArray<ThreadIssue> | undefined =>
  shell.issues === undefined || shell.issues.length === 0
    ? undefined
    : shell.issues.map(({ tracker, host, scope, key, url, displayKey, title, source }) => ({
        tracker,
        host,
        scope,
        key,
        url,
        displayKey,
        title,
        source,
      }));

const OwnerText = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
);

/** The other extension's run a thread is a step of: no conversation of its own in the lists. */
export const ThreadOwner = Schema.Struct({ extension: OwnerText, reference: OwnerText });
export type ThreadOwner = typeof ThreadOwner.Type;

export const ownerOf = (shell: Pick<OrchestrationV2ThreadShell, "workflowRun">) =>
  shell.workflowRun === undefined
    ? undefined
    : { extension: shell.workflowRun.workflow, reference: shell.workflowRun.runId };

/** The thread and run a fork continues from. */
export const ForkOf = Schema.Struct({ threadId: ThreadId, runId: Schema.NullOr(RunId) });
export type ForkOf = typeof ForkOf.Type;

export const forkOf = (
  shell: Pick<OrchestrationV2ThreadShell, "lineage" | "forkedFrom">,
): ForkOf | undefined =>
  shell.lineage.relationshipToParent === "fork" &&
  shell.lineage.parentThreadId !== null &&
  shell.lineage.sideChat !== true
    ? {
        threadId: shell.lineage.parentThreadId,
        runId: shell.forkedFrom?.type === "run" ? shell.forkedFrom.runId : null,
      }
    : undefined;

export const ThreadListItem = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: OrchestrationV2ShellThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  accessMode: RuntimeMode,
  waitingForInput: Schema.Boolean,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  itemCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  move: Schema.optional(ThreadMove),
  pullRequest: Schema.optional(ThreadPullRequest),
  issues: Schema.optional(Schema.Array(ThreadIssue)),
  owner: Schema.optional(ThreadOwner),
  forkOf: Schema.optional(ForkOf),
  sideChatOf: Schema.optional(
    ThreadId.annotate({ description: "The thread this one is a side chat of." }),
  ),
  group: Schema.optional(ThreadGroup),
  tags: Schema.optional(Schema.Array(Schema.String)),
});
export type ThreadListItem = typeof ThreadListItem.Type;

export const THREAD_TASKS_SHOWN = 10;

export const ThreadTask = Schema.Struct({
  taskId: NodeId,
  childThreadId: ThreadId,
  title: Schema.NullOr(Schema.String),
  status: OrchestrationV2Subagent.fields.status,
});
export type ThreadTask = typeof ThreadTask.Type;

export const ThreadDetail = Schema.Struct({
  ...ThreadListItem.fields,
  agentFolder: Schema.String.annotate({
    description:
      "The folder the agent works in: worktreePath, or the folder inside it the thread was started on.",
  }),
  settled: Schema.Boolean.annotate({
    description:
      "Done: threads.list leaves it out unless settled is true; threads.unsettle brings it back.",
  }),
  activeRunId: Schema.NullOr(RunId),
  runCount: NonNegativeInt,
  pendingRequestIds: Schema.optional(
    Schema.Array(RuntimeRequestId).annotate({
      description: "Approvals and questions the thread waits on; answer them with threads.respond.",
    }),
  ),
  parentThreadId: Schema.optional(
    ThreadId.annotate({ description: "The thread that delegated this one as a task." }),
  ),
  tasks: Schema.optional(
    Schema.Array(ThreadTask).annotate({
      description: `The tasks this thread delegated, last changed first, at most ${THREAD_TASKS_SHOWN}; threads.taskStatus reads one.`,
    }),
  ),
  taskCount: Schema.optional(NonNegativeInt),
});
export type ThreadDetail = typeof ThreadDetail.Type;

export const RunOutputFields = {
  output: Schema.optional(
    Schema.Json.annotate({
      description: "The result the run's agent submitted against the outputSchema it was sent.",
    }),
  ),
  owesOutput: Schema.optional(
    Schema.Literal(true).annotate({
      description:
        "The run was asked for a result and none was submitted yet; a run that ended so ended without one.",
    }),
  ),
};

export const ThreadRun = Schema.Struct({ ...OrchestratorMcpThreadRun.fields, ...RunOutputFields });
export type ThreadRun = typeof ThreadRun.Type;

/** What a run returned as data, or that it still owes it. */
export const outputOf = (run: OrchestrationV2Run) =>
  run.output !== undefined
    ? { output: run.output.value }
    : run.outputSchema !== undefined
      ? { owesOutput: true as const }
      : {};

/**
 * A run's schema can be 32 KB and would travel with every update of the run. A client only learns
 * that the run was asked for a result: an empty schema, which upstream's clients read as that flag.
 */
const askedOnly = (run: OrchestrationV2Run): OrchestrationV2Run =>
  run.outputSchema === undefined ? run : { ...run, outputSchema: {} };

export const projectionForClients = <
  P extends { readonly runs: ReadonlyArray<OrchestrationV2Run> },
>(
  projection: P,
): P =>
  projection.runs.some((run) => run.outputSchema !== undefined)
    ? { ...projection, runs: projection.runs.map(askedOnly) }
    : projection;

export const streamItemForClients = (
  item: OrchestrationV2ThreadStreamItem,
): OrchestrationV2ThreadStreamItem => {
  if (item.kind === "snapshot") {
    const projection = projectionForClients(item.projection);
    return projection === item.projection ? item : { ...item, projection };
  }
  return item.kind === "event" &&
    (item.event.type === "run.created" || item.event.type === "run.updated") &&
    item.event.payload.outputSchema !== undefined
    ? { ...item, event: { ...item.event, payload: askedOnly(item.event.payload) } }
    : item;
};

const withoutOutput = ({ output: _output, ...run }: ThreadRun): ThreadRun => run;

export const ThreadReadResult = Schema.Struct({
  thread: ThreadDetail,
  recentRuns: Schema.Array(ThreadRun),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  earlierPosition: Schema.NullOr(NonNegativeInt),
  note: Schema.optional(Schema.String),
});
export type ThreadReadResult = typeof ThreadReadResult.Type;

const iso = (dateTime: DateTime.Utc) => DateTime.formatIso(dateTime);

/** Upstream's rule for a settled thread, as its unsettled-only shell query reads it. */
export const isSettled = (shell: OrchestrationV2ThreadShell) =>
  shell.settledOverride === "settled" || shell.settledAt !== null;

export const threadStatus = (shell: OrchestrationV2ThreadShell) =>
  shell.activityRunStatus ?? shell.status;

export const listItem = (shell: OrchestrationV2ThreadShell): ThreadListItem => {
  const move = moveOf(shell.handoff);
  const pullRequest = pullRequestOf(shell);
  const issues = issuesOf(shell);
  const owner = ownerOf(shell);
  const fork = forkOf(shell);
  const sideChatOf = shell.lineage.sideChat === true ? shell.lineage.parentThreadId : null;
  return {
    threadId: shell.id,
    title: shell.title,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    accessMode: shell.runtimeMode,
    waitingForInput: shell.pendingRuntimeRequest !== null,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    itemCount: shell.visibleItemCount,
    createdAt: iso(shell.createdAt),
    updatedAt: iso(shell.updatedAt),
    ...(move === undefined ? {} : { move }),
    ...(pullRequest === undefined ? {} : { pullRequest }),
    ...(issues === undefined ? {} : { issues }),
    ...(owner === undefined ? {} : { owner }),
    ...(fork === undefined ? {} : { forkOf: fork }),
    ...(sideChatOf === null ? {} : { sideChatOf }),
    ...(shell.group == null ? {} : { group: shell.group }),
    ...tagsOf(shell),
  };
};

/** A thread's tags, or nothing while it has none. */
export const tagsOf = (shell: Pick<OrchestrationV2ThreadShell, "tags">) =>
  shell.tags === undefined || shell.tags.length === 0 ? {} : { tags: shell.tags };

const ListCursor = Schema.fromJsonString(Schema.Tuple([Schema.Number, Schema.String]));

/** A cursor that continues threads.list after this thread. */
export const encodeListCursor = (shell: OrchestrationV2ThreadShell) =>
  Buffer.from(
    Schema.encodeSync(ListCursor)([DateTime.toEpochMillis(shell.updatedAt), shell.id]),
  ).toString("base64url");

/** Where the list continues after `shell`. */
export const listPosition = (shell: OrchestrationV2ThreadShell): ThreadListPosition => ({
  updatedAt: iso(shell.updatedAt),
  threadId: shell.id,
});

/** Where a cursor from encodeListCursor continues, or null when it is not one. */
export const decodeListCursor = (cursor: string): ThreadListPosition | null => {
  const decoded = Schema.decodeUnknownOption(ListCursor)(
    Buffer.from(cursor, "base64url").toString("utf8"),
  );
  if (Option.isNone(decoded)) return null;
  const [updatedAtMs, threadId] = decoded.value;
  return Option.match(DateTime.make(updatedAtMs), {
    onNone: () => null,
    onSome: (updatedAt) => ({
      updatedAt: DateTime.formatIso(updatedAt),
      threadId: ThreadId.make(threadId),
    }),
  });
};

export const threadDetail = (input: {
  readonly shell: OrchestrationV2ThreadShell;
  readonly agentFolder: string;
  readonly runCount: number;
  readonly pendingRequestIds: ReadonlyArray<RuntimeRequestId>;
  readonly tasks?: { readonly shown: ReadonlyArray<ThreadTask>; readonly total: number };
}): ThreadDetail => ({
  ...listItem(input.shell),
  agentFolder: input.agentFolder,
  settled: isSettled(input.shell),
  activeRunId: input.shell.activeRunId,
  runCount: input.runCount,
  ...(input.pendingRequestIds.length === 0 ? {} : { pendingRequestIds: input.pendingRequestIds }),
  ...(input.shell.lineage.relationshipToParent === "subagent" &&
  input.shell.lineage.parentThreadId !== null
    ? { parentThreadId: input.shell.lineage.parentThreadId }
    : {}),
  ...(input.tasks === undefined || input.tasks.total === 0
    ? {}
    : { tasks: input.tasks.shown, taskCount: input.tasks.total }),
});

export const threadRun = (
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  run: OrchestrationV2Run,
): ThreadRun => ({
  runId: run.id,
  ordinal: run.ordinal,
  status: run.status,
  providerInstanceId: run.modelSelection.instanceId,
  model: run.modelSelection.model,
  executedModel: latestProviderTurnForAttempt(providerTurns, run.activeAttemptId)?.model ?? null,
  requestedAt: iso(run.requestedAt),
  startedAt: run.startedAt === null ? null : iso(run.startedAt),
  completedAt: run.completedAt === null ? null : iso(run.completedAt),
  ...outputOf(run),
});

const jsonText = (value: unknown) => {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const lines = (parts: ReadonlyArray<string | undefined>) =>
  parts.filter((line): line is string => line !== undefined).join("\n");

const turnItemText = (item: OrchestrationV2TurnItem): string | null => {
  switch (item.type) {
    case "notification":
      return lines([item.summary, item.detail]);
    case "user_message":
      return assistantCitationsToPlainText(item.text);
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return lines([
        item.explanation,
        ...item.steps.map((step) => `[${step.status}] ${step.text}`),
      ]);
    case "user_input_request":
      return item.questionAnswer === undefined
        ? jsonText(item.questions)
        : jsonText({ answers: item.questionAnswer.answers, questions: item.questions });
    case "file_change":
      return lines([
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]);
    case "command_execution":
      return lines([`$ ${item.input}`, item.output]);
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return lines([item.prompt ?? item.requestKind, item.reason]);
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject}: ${item.feedbackStatus}.`;
    case "handoff_request":
      return `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${
        item.failure === undefined
          ? `${item.handoffStatus}.`
          : `${item.handoffStatus}, but the move failed: ${item.failure}`
      }`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({ toolName: item.toolName, input: item.input, output: item.output });
  }
};

/** A cut inside a surrogate pair would leave half an emoji on each page. */
const textPageEnd = (text: string | null, offset: number, maxChars: number) => {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
};

const textPageStart = (text: string | null, offset: number) => {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const previous = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    ? offset - 1
    : offset;
};

interface ItemInput {
  readonly row: OrchestrationV2ProjectedTurnItem;
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messages: ReadonlyMap<string, OrchestrationV2ConversationMessage>;
}

const timelineItem = (input: ItemInput): OrchestratorMcpThreadTimelineItem => {
  const text = turnItemText(input.row.item);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message = messageId === null ? undefined : input.messages.get(messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    status: input.row.item.status,
    title: input.row.item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    updatedAt: iso(input.row.item.updatedAt),
  };
};

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest length in [low, high] that `fits`, or `low - 1`. */
const longestFitting = (low: number, high: number, fits: (length: number) => boolean) => {
  let best = low - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
};

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
const timelineItemWithin = (input: ItemInput, maxBytes: number) => {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => jsonBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || jsonBytes(item) <= maxBytes) return item;
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => jsonBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
};

/**
 * One page of a thread's items that fits RESULT_MAX_BYTES with the thread and its runs,
 * read from the end the caller pages toward. A page that does not fit keeps the items
 * nearest that end and says where the rest begin.
 */
export const readPage = (input: {
  readonly thread: ThreadDetail;
  readonly recentRuns: ReadonlyArray<ThreadRun>;
  readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly hasMore: boolean;
  readonly hasEarlier: boolean;
  readonly newestFirst: boolean;
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messages: ReadonlyMap<string, OrchestrationV2ConversationMessage>;
}): ThreadReadResult => {
  const runsNote = (recentRuns: ReadonlyArray<ThreadRun>, outputLeftOut: boolean) =>
    [
      recentRuns.length < input.recentRuns.length
        ? runsLeftOutNote(input.recentRuns.length - recentRuns.length)
        : undefined,
      outputLeftOut ? OUTPUT_LEFT_OUT_NOTE : undefined,
    ].filter((note) => note !== undefined);
  const envelopeWith = (recentRuns: ReadonlyArray<ThreadRun>, outputLeftOut: boolean) => ({
    thread: input.thread,
    recentRuns,
    items: [],
    nextPosition: null,
    hasMore: false,
    earlierPosition: null,
    note: [OLDER_NOTE, NEWER_NOTE, TRUNCATED_NOTE, ...runsNote(recentRuns, outputLeftOut)].join(
      " ",
    ),
  });
  const fits = (recentRuns: ReadonlyArray<ThreadRun>, outputLeftOut: boolean) =>
    jsonBytes(envelopeWith(recentRuns, outputLeftOut)) <= RESULT_MAX_BYTES / 2;
  const [newest] = input.recentRuns;
  const outputLeftOut = newest?.output !== undefined && !fits(input.recentRuns.slice(0, 1), false);
  const runs =
    newest === undefined || !outputLeftOut
      ? input.recentRuns
      : [withoutOutput(newest), ...input.recentRuns.slice(1)];
  const runsKept = longestFitting(
    Math.min(1, runs.length),
    runs.length,
    (count) => count <= 1 || fits(runs.slice(0, count), outputLeftOut),
  );
  const recentRuns = runs.slice(0, runsKept);
  const budget = RESULT_MAX_BYTES - jsonBytes(envelopeWith(recentRuns, outputLeftOut));
  const inputs = input.rows.map((row) => ({
    row,
    maxChars: input.maxChars,
    messages: input.messages,
    ...(input.textOffset === undefined ? {} : { textOffset: input.textOffset }),
  }));
  const kept: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const each of input.newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(each);
    bytes += jsonBytes(item) + (kept.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      kept.push(item);
      continue;
    }
    if (kept.length === 0) kept.push(timelineItemWithin(each, budget));
    break;
  }
  const items = input.newestFirst ? kept.toReversed() : kept;
  const start = input.newestFirst ? inputs.length - items.length : 0;
  const hasMore = input.hasMore || (!input.newestFirst && items.length < inputs.length);
  const earlierPosition = input.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null;
  const notes = [
    earlierPosition === null ? undefined : OLDER_NOTE,
    hasMore ? NEWER_NOTE : undefined,
    items.some((item) => item.textTruncated) ? TRUNCATED_NOTE : undefined,
    ...runsNote(recentRuns, outputLeftOut),
  ].filter((note) => note !== undefined);
  return {
    thread: input.thread,
    recentRuns,
    items,
    nextPosition: items.at(-1)?.position ?? null,
    hasMore,
    earlierPosition,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
};
