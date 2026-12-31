// Follows the order of T3 Code's apps/server/src/mcp/OrchestratorMcpService.ts (delegateTask, readTask,
// awaitTask, waitForTask and cancelTask, with the helpers they read) at commit
// ecc3ba72778f1835c1d6df110f4080e387b8f282, https://github.com/pingdotgg/t3code. The caller's
// checks, the target agent, the child's worktree and following a task on another machine are the
// host's.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  type ModelSelection,
  type NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2RemoteTaskChild,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskCancelResult,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  ProviderRequestKind,
  type RunId,
  type RuntimeMode,
  type ThreadId,
} from "@unblock/orchestration-contracts";
import { derive } from "@unblock/provider-core/server/IdAllocator";
import {
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@unblock/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { DispatchModeLimit, type DispatchModeRefusal } from "../orchestration/DispatchModeLimit.ts";
import { REMOTE_DELEGATED_TASK_CONDITION } from "../orchestration/remoteDelegatedTask.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration/UserFacingErrors.ts";

/** What a parent reads of a task it delegated. */
export const DelegatedTask = Schema.Struct({
  taskId: OrchestratorMcpDelegateTaskResult.fields.taskId,
  childThreadId: OrchestratorMcpDelegateTaskResult.fields.childThreadId,
  childRunId: OrchestratorMcpDelegateTaskResult.fields.childRunId,
  /** Its thread on the linked machine it runs on, which `machines.call` also takes by this id. */
  remoteChild: Schema.optional(
    OrchestrationV2RemoteTaskChild.mapFields(Struct.pick(["environmentId", "threadId", "label"])),
  ),
  title: Schema.NullOr(Schema.String),
  status: OrchestratorMcpDelegateTaskResult.fields.status,
  workState: OrchestratorMcpDelegateTaskResult.fields.workState,
  providerInstanceId: OrchestratorMcpDelegateTaskResult.fields.providerInstanceId,
  model: OrchestratorMcpDelegateTaskResult.fields.model,
  summary: OrchestratorMcpDelegateTaskResult.fields.summary.annotate({
    description: "The task's result: the child's final answer once it ended, else null.",
  }),
  hasPendingQuestion: Schema.Boolean.annotate({
    description:
      "The child waits on a question. Read it with threads.read on childThreadId and answer it with threads.respond, or ask the user.",
  }),
  pendingApproval: OrchestratorMcpDelegateTaskResult.fields.pendingApproval,
  waitTimedOut: OrchestratorMcpDelegateTaskResult.fields.waitTimedOut,
  next: Schema.optional(Schema.String),
});
export type DelegatedTask = typeof DelegatedTask.Type;

export const CancelResult = OrchestratorMcpTaskCancelResult;
export type CancelResult = typeof CancelResult.Type;

export class DelegatedTaskError extends Schema.TaggedError<DelegatedTaskError>()(
  "DelegatedTaskError",
  { message: Schema.String },
) {}

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;
const MAX_LISTED_TASKS = 10;
/** The tasks one thread may have running at once. */
const MAX_RUNNING_TASKS = 8;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;

type TerminalTaskStatus = "completed" | "failed" | "cancelled" | "interrupted";

const fail = (message: string) => Effect.fail(new DelegatedTaskError({ message }));

const errorMessage = (error: unknown) =>
  userFacingDispatchErrorMessage(error) ??
  (error instanceof Error ? error.message : "The orchestrator refused the command.");

const unreadable = (threadId: ThreadId) => (error: unknown) =>
  new DelegatedTaskError({ message: `Unable to read thread ${threadId}: ${errorMessage(error)}` });

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): DelegatedTask["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function delegatedTaskRun(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = child.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) return child.runs[0];
  return spawnTransfer.targetRunId === null
    ? undefined
    : child.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

const isTerminalTaskStatus = (status: DelegatedTask["status"]): status is TerminalTaskStatus =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

const delivered = (waited: Option.Option<DelegatedTask>) =>
  Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);

const endsTaskWait = (result: DelegatedTask) =>
  result.hasPendingQuestion ||
  result.pendingApproval !== null ||
  isTerminalTaskStatus(result.status);

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: DelegatedTask["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** What a new task is started with, once the host has checked the caller and resolved the agent. */
export interface TaskRequest {
  readonly parentThreadId: ThreadId;
  /** Names the request, so a retry with the same key starts nothing again. */
  readonly requestKey: string;
  readonly task: string;
  readonly title?: string | undefined;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The child gets a workspace of its own, prepared by `prepare` once its thread exists. */
  readonly workspace?:
    | {
        readonly strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
        readonly prepare: (
          childThreadId: ThreadId,
        ) => Effect.Effect<
          { readonly branch: string; readonly worktreePath: string },
          DelegatedTaskError
        >;
      }
    | undefined;
  readonly mode: "async" | "wait";
  readonly timeoutMs?: number | undefined;
}

/** A new task whose child is a thread on a linked machine, which `place` makes and `follow` runs. */
export interface RemoteTaskRequest extends Pick<
  TaskRequest,
  "parentThreadId" | "requestKey" | "task" | "title" | "modelSelection" | "mode" | "timeoutMs"
> {
  readonly driver: ProviderDriverKind;
  readonly place: Effect.Effect<OrchestrationV2RemoteTaskChild, DelegatedTaskError>;
  readonly follow: (taskId: NodeId) => Effect.Effect<void>;
}

/** A command id of the same length at any depth: a task's own thread id is derived from it. */
const commandIdFor = (parentThreadId: ThreadId, requestKey: string, operation: string) =>
  CommandId.make(
    [
      "command",
      "delegate",
      NodeCrypto.createHash("sha256").update(parentThreadId).digest("base64url").slice(0, 22),
      operation,
      requestKey,
    ]
      .map(encodeURIComponent)
      .join(":"),
  );

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;

  const locks = new Map<ThreadId, { readonly lock: Semaphore.Semaphore; holders: number }>();
  /** Runs `effect` alone among the delegations of one parent thread. */
  const alone = <A, E, R>(parentThreadId: ThreadId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = locks.get(parentThreadId) ?? { lock: Semaphore.makeUnsafe(1), holders: 0 };
        entry.holders += 1;
        locks.set(parentThreadId, entry);
        return entry;
      }),
      (entry) => Semaphore.withPermit(entry.lock)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.holders -= 1;
          if (entry.holders === 0) locks.delete(parentThreadId);
        }),
    );

  /** The tasks of each thread that another machine is still being asked to take. */
  const placing = new Map<ThreadId, number>();
  const countPlacing = (parentThreadId: ThreadId, change: 1 | -1) =>
    Effect.sync(() => {
      const count = (placing.get(parentThreadId) ?? 0) + change;
      if (count === 0) placing.delete(parentThreadId);
      else placing.set(parentThreadId, count);
    });

  const runningTasks = (parentThreadId: ThreadId) =>
    sql<{ readonly running: number }>`
      SELECT COUNT(*) AS running FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${parentThreadId}
        AND status IN ('pending', 'starting', 'running', 'waiting')
        AND origin = 'app_owned'
        AND (child_thread_id IS NOT NULL OR (${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}))
    `.pipe(
      Effect.map((rows) => (rows[0]?.running ?? 0) + (placing.get(parentThreadId) ?? 0)),
      Effect.mapError(unreadable(parentThreadId)),
    );

  const underCap = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
    const running = yield* runningTasks(parentThreadId);
    if (running >= MAX_RUNNING_TASKS) {
      return yield* fail(
        `This thread already has ${running} tasks running, the most it may. Wait for one to end, or cancel one with threads.taskCancel.`,
      );
    }
  });

  const activeRun = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
    const { runs } = yield* threads
      .getThreadRecords(parentThreadId, ["runs"], {
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
      })
      .pipe(Effect.mapError(unreadable(parentThreadId)));
    const run = ThreadManagementService.latestActiveRun({ runs });
    if (run === undefined || run.rootNodeId === null) {
      return yield* fail(
        "A task is delegated from a run in progress: this thread has none. Delegate while working on a turn.",
      );
    }
    return { id: run.id, rootNodeId: run.rootNodeId };
  });

  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threads.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError(unreadable(threadId)),
    );

  const taskNotFound = Effect.fn("DelegatedTasks.taskNotFound")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ): Effect.fn.Return<never, DelegatedTaskError> {
    const owner = yield* threads
      .findAppOwnedTaskThreadId(taskId)
      .pipe(Effect.mapError(unreadable(parentThreadId)));
    if (owner !== null && owner !== parentThreadId) {
      return yield* fail(
        `Delegated task ${taskId} belongs to thread ${owner}, not thread ${parentThreadId}. Only the thread that delegated a task can check or cancel it.`,
      );
    }
    const { subagents } = yield* threads
      .getThreadRecords(parentThreadId, ["subagents"], { omitSettledSubagents: true })
      .pipe(Effect.mapError(unreadable(parentThreadId)));
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* fail(
      `No delegated task with id ${taskId} exists on thread ${parentThreadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const acknowledge = Effect.fnUntraced(function* (task: OrchestrationV2Subagent) {
    const { id: taskId, threadId: parentThreadId, completionDelivery } = task;
    if (
      completionDelivery?.state === "acknowledged" ||
      (completionDelivery?.state === "disposed" && !completionDelivery.sharedRemoteResult)
    ) {
      return;
    }
    const { runs } = yield* threads
      .getThreadRecords(parentThreadId, ["runs"], {
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
      })
      .pipe(Effect.mapError(unreadable(parentThreadId)));
    const observingRun = ThreadManagementService.latestActiveRun({ runs });
    yield* threads
      .dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: commandIdFor(
          parentThreadId,
          `${taskId}:${observingRun?.id ?? "idle"}`,
          "acknowledge",
        ),
        parentThreadId,
        taskId,
        observedByRunId: observingRun?.id ?? null,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new DelegatedTaskError({
              message: `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
            }),
        ),
      );
  });

  /** A task on another machine, as its row here says: its follower records how it ended. */
  const readRemote = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    { environmentId, threadId, label }: OrchestrationV2RemoteTaskChild,
    options: { readonly waitTimedOut?: boolean; readonly acknowledge?: boolean },
  ) {
    const ended = task.result !== null;
    const status = !ended
      ? "running"
      : task.status === "failed" || task.status === "cancelled" || task.status === "interrupted"
        ? task.status
        : "completed";
    if (options.acknowledge === true && ended) yield* acknowledge(task);
    return {
      taskId: task.id,
      childThreadId: null,
      childRunId: null,
      remoteChild: { environmentId, threadId, label },
      title: task.title,
      status,
      workState: ended ? "result_available" : "working",
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      summary: task.result,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: options.waitTimedOut === true,
      ...(ended ? {} : { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }),
    } satisfies DelegatedTask;
  });

  const read = Effect.fn("DelegatedTasks.read")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    options: { readonly waitTimedOut?: boolean; readonly acknowledge?: boolean } = {},
  ): Effect.fn.Return<DelegatedTask, DelegatedTaskError> {
    const task = (yield* loadTasks(parentThreadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === parentThreadId,
    );
    if (task === undefined) return yield* taskNotFound(parentThreadId, taskId);
    if (task.childThreadId === null) {
      return task.remoteChild === undefined
        ? yield* taskNotFound(parentThreadId, taskId)
        : yield* readRemote(task, task.remoteChild, options);
    }
    const childThreadId = task.childThreadId;
    const child = yield* threads
      .getThreadRecords(
        childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(Effect.mapError(unreadable(childThreadId)));
    const childRun = delegatedTaskRun(child, task);
    const progress = delegatedTaskProgress(child, {
      unsettled: task.result === null && task.cancelledRunId === undefined,
    });
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(child, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined
        ? progress.resultRun
        : delegatedTaskResultRun(
            followupRuns,
            task.cancelledRunId === undefined ? child.messages : [],
          );
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, child)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.result === null &&
      taskWorkState === "result_available" &&
      (yield* threads
        .delegatedTaskResultPending(childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(unreadable(childThreadId))));
    const workState =
      task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running";
    const summaryRun =
      task.result === null && isTerminalTaskStatus(status) ? taskResultRun : undefined;
    const reportRuns = summaryRun === undefined ? [] : delegatedTaskReportRuns(child, summaryRun);
    const resultRunIds = [
      ...new Set(
        [...(summaryRun === undefined ? [] : [summaryRun]), ...reportRuns].map((run) => run.id),
      ),
    ];
    const resultRecords =
      resultRunIds.length === 0
        ? { messages: [], turnItems: [] }
        : yield* threads
            .getThreadRecords(childThreadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(unreadable(childThreadId)));
    const summary =
      summaryRun === undefined
        ? task.result
        : subagentResultForRun(
            {
              providerTurns: child.providerTurns,
              messages: [...child.messages, ...resultRecords.messages],
              turnItems: resultRecords.turnItems,
              runs: reportRuns,
            },
            summaryRun,
          ).text;
    const executionRun = taskResultRun ?? childRun;
    const modelSelection = executionRun?.modelSelection ??
      child.thread.modelSelection ?? { instanceId: task.providerInstanceId, model: task.model };
    const result: DelegatedTask = {
      taskId: task.id,
      childThreadId,
      childRunId: childRun?.id ?? null,
      title: task.title,
      status,
      workState,
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      summary,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        child.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(child, task.id, childRun),
      waitTimedOut: options.waitTimedOut === true,
    };
    const response: DelegatedTask =
      endsTaskWait(result) || task.completionDelivery?.state === "disposed"
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (options.acknowledge === true && isTerminalTaskStatus(status)) yield* acknowledge(task);
    return response;
  });

  const waitForTask = (parentThreadId: ThreadId, taskId: NodeId, timeoutMs: number) =>
    Effect.gen(function* () {
      const afterSequence = yield* threads
        .getThreadEventSequence(parentThreadId)
        .pipe(Effect.mapError(unreadable(parentThreadId)));
      const initial = yield* read(parentThreadId, taskId, { acknowledge: true });
      if (endsTaskWait(initial)) return Option.some(initial);
      const { childThreadId } = initial;
      return yield* Stream.mergeAll(
        TASK_WAKE_EVENTS.flatMap(({ thread, eventType }) => {
          const threadId = thread === "parent" ? parentThreadId : childThreadId;
          return threadId === null
            ? []
            : threads
                .streamStoredEventsFrom({ threadId, afterSequence, eventType })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      thread === "child" ||
                      event.type !== "subagent.updated" ||
                      event.payload.id === taskId,
                  ),
                );
        }),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(unreadable(parentThreadId)),
        Stream.mapEffect(() => read(parentThreadId, taskId, { acknowledge: true })),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten));

  /**
   * Blocks for mode wait. A wait that ends without a terminal result, a caller that went away
   * included, makes the task wake its parent when it ends, so the result still arrives.
   */
  const awaitTask = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    requestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
  ) =>
    Effect.gen(function* () {
      const timeoutMs = Math.min(
        MAX_WAIT_TIMEOUT_MS,
        Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
      );
      const upgradeWake = threads
        .dispatch({
          type: "delegated_task.wake-policy",
          commandId: commandIdFor(parentThreadId, requestKey, "wake-policy"),
          parentThreadId,
          taskId,
          completionWake: "always",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not make a delegated task wake its parent", { taskId, cause }),
          ),
        );
      const waited = yield* restore(waitForTask(parentThreadId, taskId, timeoutMs)).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
        ),
      );
      if (Option.isSome(waited) && delivered(waited)) return waited.value;
      return yield* restore(
        read(parentThreadId, taskId, { waitTimedOut: Option.isNone(waited), acknowledge: true }),
      );
    });

  const delegate = Effect.fn("DelegatedTasks.delegate")(function* (request: TaskRequest) {
    const parentRun = yield* activeRun(request.parentThreadId);
    const commandId = commandIdFor(request.parentThreadId, request.requestKey, "delegate");
    const dispatchTask = threads
      .dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId,
        parentThreadId: request.parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        task: request.task,
        ...(request.title === undefined ? {} : { title: request.title }),
        modelSelection: request.modelSelection,
        runtimeMode: request.runtimeMode,
        interactionMode: request.interactionMode,
        ...(request.workspace === undefined
          ? {}
          : { workspaceStrategy: request.workspace.strategy }),
        completionWake: request.mode === "wait" ? "settled_only" : "always",
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new DelegatedTaskError({
              message: `Unable to delegate the task: ${errorMessage(error)}`,
            }),
        ),
      );
    const checkAndDispatch = Effect.gen(function* () {
      if (!(yield* threads.hasReceipt(commandId))) yield* underCap(request.parentThreadId);
      return yield* dispatchTask;
    });
    /** The child's run a fresh request created and left for its worktree to be made. */
    const preparedRunOf = (result: Effect.Success<typeof dispatchTask>) => {
      const taskEvent = result.storedEvents.find(
        (stored) =>
          stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
      );
      if (taskEvent?.event.type !== "subagent.updated") return undefined;
      const childThreadId = taskEvent.event.payload.childThreadId;
      const childRunEvent = result.storedEvents.find(
        (stored) => stored.event.type === "run.created" && stored.event.threadId === childThreadId,
      );
      return result.replayed !== true &&
        request.workspace !== undefined &&
        childThreadId !== null &&
        childRunEvent?.event.type === "run.created" &&
        childRunEvent.event.payload.workspacePreparation !== undefined
        ? { childThreadId, childRunId: childRunEvent.event.payload.id }
        : undefined;
    };
    const abandon = (prepared: ReturnType<typeof preparedRunOf>) =>
      prepared === undefined
        ? Effect.void
        : failPrepared(
            commandId,
            prepared.childThreadId,
            prepared.childRunId,
            "The delegation was interrupted while the task's worktree was being made.",
          );
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let dispatched: Effect.Success<typeof dispatchTask> | undefined;
        const result = yield* restore(
          alone(
            request.parentThreadId,
            Effect.uninterruptible(
              Effect.tap(checkAndDispatch, (done) =>
                Effect.sync(() => {
                  dispatched = done;
                }),
              ),
            ),
          ),
        ).pipe(
          Effect.onInterrupt(() =>
            dispatched === undefined ? Effect.void : abandon(preparedRunOf(dispatched)),
          ),
        );
        const taskEvent = result.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        if (taskEvent?.event.type !== "subagent.updated") {
          return yield* fail("The delegated task produced no task record.");
        }
        const found = taskEvent.event.payload.id;
        const prepared = preparedRunOf(result);
        if (prepared !== undefined) {
          yield* prepareChild(
            request,
            commandId,
            prepared.childThreadId,
            prepared.childRunId,
            restore,
          ).pipe(Effect.onInterrupt(() => abandon(prepared)));
        }
        return yield* request.mode === "wait"
          ? awaitTask(request.parentThreadId, found, request.requestKey, request.timeoutMs, restore)
          : restore(read(request.parentThreadId, found));
      }),
    );
  });

  /**
   * The child's thread is made before the task is recorded, and gets the task only from `follow`
   * after it, so nothing runs there that the parent doesn't know of.
   */
  const delegateRemote = Effect.fn("DelegatedTasks.delegateRemote")(function* (
    request: RemoteTaskRequest,
  ) {
    const { parentThreadId, requestKey } = request;
    yield* activeRun(parentThreadId);
    const commandId = commandIdFor(parentThreadId, requestKey, "delegate");
    const taskId = derive.delegatedTaskNode({ commandId });
    yield* Effect.acquireUseRelease(
      alone(
        parentThreadId,
        Effect.andThen(underCap(parentThreadId), countPlacing(parentThreadId, 1)),
      ),
      () =>
        Effect.gen(function* () {
          const remoteChild = yield* request.place;
          const parentRun = yield* activeRun(parentThreadId);
          yield* threads
            .dispatch({
              type: "delegated_task.remote.request",
              commandId,
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId,
              task: request.task,
              ...(request.title === undefined ? {} : { title: request.title }),
              driver: request.driver,
              modelSelection: request.modelSelection,
              remoteChild,
              completionWake: request.mode === "wait" ? "settled_only" : "always",
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new DelegatedTaskError({
                    message: `Unable to delegate the task: ${errorMessage(error)}`,
                  }),
              ),
              Effect.andThen(request.follow(taskId)),
              Effect.uninterruptible,
            );
        }),
      () => countPlacing(parentThreadId, -1),
    );
    return yield* request.mode === "wait"
      ? awaitTask(parentThreadId, taskId, requestKey, request.timeoutMs)
      : read(parentThreadId, taskId);
  });

  /** Whether a task was already requested with this key, so a retry needs no checks again. */
  const requested = (parentThreadId: ThreadId, requestKey: string) =>
    threads.hasReceipt(commandIdFor(parentThreadId, requestKey, "delegate"));

  /** The task a request with this key started, read or waited for as a first call would be. */
  const replay = (input: {
    readonly parentThreadId: ThreadId;
    readonly requestKey: string;
    readonly mode: "async" | "wait";
    readonly timeoutMs?: number | undefined;
  }) => {
    const taskId = derive.delegatedTaskNode({
      commandId: commandIdFor(input.parentThreadId, input.requestKey, "delegate"),
    });
    return input.mode === "wait"
      ? awaitTask(input.parentThreadId, taskId, input.requestKey, input.timeoutMs)
      : read(input.parentThreadId, taskId);
  };

  /** Fails a child's run that was left for its worktree to be made, saying why. */
  const failPrepared = (
    commandId: CommandId,
    childThreadId: ThreadId,
    childRunId: RunId,
    reason: string,
  ) =>
    threads
      .dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make(`${commandId}:prepare-failed`),
        threadId: childThreadId,
        runId: childRunId,
        failure: {
          class: "unknown",
          code: "workspace_preparation_failed",
          message: reason,
          retryable: false,
        },
      })
      .pipe(Effect.ignore);

  /**
   * Makes the child's worktree, which `restore` lets a stop or a caller that
   * went away interrupt, then starts its run there, or fails the run with why.
   */
  const prepareChild = (
    request: TaskRequest,
    commandId: CommandId,
    childThreadId: ThreadId,
    childRunId: RunId,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const prepared = yield* Effect.exit(restore(request.workspace!.prepare(childThreadId)));
      if (Exit.hasInterrupts(prepared)) return yield* prepared;
      if (Exit.isFailure(prepared)) {
        const reason = Option.match(Exit.findErrorOption(prepared), {
          onNone: () => "The child's worktree could not be made.",
          onSome: (error) => error.message,
        });
        yield* failPrepared(commandId, childThreadId, childRunId, reason);
        return yield* fail(`The task's worktree could not be made: ${reason}`);
      }
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${commandId}:worktree`),
          threadId: childThreadId,
          branch: prepared.value.branch,
          worktreePath: prepared.value.worktreePath,
        })
        .pipe(
          Effect.andThen(
            threads.dispatch({
              type: "prepared-run.release",
              commandId: CommandId.make(`${commandId}:release`),
              threadId: childThreadId,
              runId: childRunId,
            }),
          ),
          Effect.mapError(
            (error) =>
              new DelegatedTaskError({
                message: `The task's worktree was made at ${prepared.value.worktreePath}, but its run could not start: ${errorMessage(error)}`,
              }),
          ),
        );
    });

  const cancel = Effect.fn("DelegatedTasks.cancel")(function* (input: {
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    /** What the stopped run says about why. Without it, a person stopped it. */
    readonly reason: string | undefined;
    readonly limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    };
  }) {
    const { parentThreadId, taskId, reason } = input;
    const current = yield* read(parentThreadId, taskId);
    const childThreadId = current.childThreadId;
    const key = `${taskId}:${DateTime.toEpochMillis(yield* DateTime.now)}`;
    const parentTask = (yield* loadTasks(parentThreadId, [taskId])).find(
      (task) => task.id === taskId && task.origin === "app_owned",
    );
    const disposeCompletionDelivery =
      parentTask?.completionDelivery?.state === "disposed"
        ? Effect.void
        : threads
            .dispatch({
              type: "delegated_task.completion-delivery.dispose",
              commandId: commandIdFor(parentThreadId, key, "cancel-delivery"),
              parentThreadId,
              taskId,
            })
            .pipe(
              Effect.asVoid,
              Effect.mapError(
                (error) =>
                  new DelegatedTaskError({
                    message: `Unable to stop delegated task ${taskId} reporting back: ${errorMessage(error)}`,
                  }),
              ),
            );
    if (childThreadId === null) {
      yield* disposeCompletionDelivery;
      if (isTerminalTaskStatus(current.status)) return { taskId, status: current.status };
      yield* threads
        .dispatch({
          type: "delegated_task.remote.complete",
          commandId: commandIdFor(parentThreadId, key, "cancel"),
          parentThreadId,
          taskId,
          status: "cancelled",
          result: reason ?? "Stopped by the user.",
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new DelegatedTaskError({
                message: `Unable to stop delegated task ${taskId}: ${errorMessage(error)}`,
              }),
          ),
        );
      return { taskId, status: "cancel_requested" } satisfies CancelResult;
    }
    const stopChild = Effect.gen(function* () {
      const commandId = commandIdFor(parentThreadId, key, "cancel");
      yield* threads
        .cancelDelegatedTask({
          parentThreadId,
          taskId,
          command: {
            type: "thread.stop",
            commandId,
            threadId: childThreadId,
            stopDelegatedTasks: false,
            reason,
          },
          stopDescendants: (remoteDispatch) =>
            threads.stopDelegatedTasks({
              threadId: childThreadId,
              commandId,
              reason,
              remoteDispatch,
            }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new DelegatedTaskError({
                message: `Unable to stop delegated task ${taskId}: ${errorMessage(error)}`,
              }),
          ),
        );
      const stopped = yield* threads
        .getThreadRecords(childThreadId, ["runs", "messages"], { messageRoles: ["user"] })
        .pipe(Effect.mapError(unreadable(childThreadId)));
      const parentMessageIds = new Set(
        stopped.messages
          .filter((message) => message.senderThreadId === parentThreadId)
          .map((message) => message.id),
      );
      for (const run of stopped.runs) {
        if (
          run.status !== "queued" ||
          (run.delegatedTaskId !== taskId &&
            run.id !== current.childRunId &&
            !parentMessageIds.has(run.userMessageId))
        )
          continue;
        yield* threads
          .dispatch({
            type: "queued-run.cancel",
            commandId: commandIdFor(parentThreadId, key, `cancel-queued:${run.id}`),
            threadId: childThreadId,
            runId: run.id,
          })
          .pipe(Effect.mapError(unreadable(childThreadId)));
      }
    });
    const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
    const stopWithinLimit = stopChild.pipe(
      Effect.provideService(DispatchModeLimit, { ...input.limits, refused }),
      Effect.catch((error) =>
        Effect.flatMap(Ref.get(refused), (refusal) =>
          refusal === undefined
            ? Effect.fail(error)
            : fail(
                `Thread ${refusal.threadId} now runs at ${refusal.runtimeMode}/${refusal.interactionMode}, above this thread's; its user changed it while the task was being cancelled.`,
              ),
        ),
      ),
    );
    if (isTerminalTaskStatus(current.status)) {
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery;
      return { taskId, status: current.status } satisfies CancelResult;
    }
    const { runs } = yield* threads
      .getThreadRecords(childThreadId, ["runs"])
      .pipe(Effect.mapError(unreadable(childThreadId)));
    if (
      current.workState !== "waiting_for_children" &&
      ThreadManagementService.latestActiveRun({ runs }) === undefined &&
      !runs.some(
        (run) =>
          run.status === "queued" &&
          (run.delegatedTaskId === taskId || run.id === current.childRunId),
      )
    ) {
      return yield* fail(`Delegated task ${taskId} has no run to stop.`);
    }
    yield* stopWithinLimit;
    yield* disposeCompletionDelivery.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not stop a cancelled task reporting back", { taskId, cause }),
      ),
    );
    return { taskId, status: "cancel_requested" } satisfies CancelResult;
  });

  return { delegate, delegateRemote, requested, replay, read, cancel };
});

export type DelegatedTasks = Effect.Success<typeof make>;
