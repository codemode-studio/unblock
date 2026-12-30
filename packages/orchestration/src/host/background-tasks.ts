import {
  CommandId,
  isOrchestrationV2WorkActive,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@unblock/orchestration-contracts";
import {
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
} from "@unblock/orchestration-shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderSessionManager from "../orchestration/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import * as TaskList from "./task-list.ts";

export class BackgroundTaskNotStopped extends Schema.TaggedError<BackgroundTaskNotStopped>()(
  "BackgroundTaskNotStopped",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const names = (item: OrchestrationV2TurnItem, taskId: string) =>
  item.id === taskId ||
  item.nativeItemRef?.nativeId === taskId ||
  (item.type === "subagent" && item.subagentId === taskId);

const notAlone = new BackgroundTaskNotStopped({
  message: "Its agent can’t stop this one alone. Stop all of them instead.",
});

/**
 * Ends a subagent a thread has at work, or one thing it runs in the background.
 * `cancelDelegated` ends a task it delegated.
 */
export const stop = Effect.fn("BackgroundTasks.stop")(function* <E>(input: {
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly commandId: CommandId;
  readonly cancelDelegated: (taskId: NodeId) => Effect.Effect<unknown, E>;
}) {
  const { threadId, taskId, commandId } = input;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const subagentOf = (id: NodeId) =>
    threads
      .getThreadRecords(threadId, ["subagents"], { subagentIds: [id] })
      .pipe(Effect.map(({ subagents }) => subagents.find((each) => each.id === id)));
  const stopSubagent = Effect.fnUntraced(function* (subagent: OrchestrationV2Subagent) {
    if (!TaskList.endsAlone(subagent)) return yield* notAlone;
    if (subagent.origin === "app_owned") return yield* input.cancelDelegated(subagent.id);
    if (subagent.runId === null) return yield* notAlone;
    yield* threads.dispatch({
      type: "subagent.stop",
      commandId,
      threadId,
      runId: subagent.runId,
      subagentId: subagent.id,
    });
  });
  const shell = yield* threads.getThreadShell(threadId);
  const working = shell && (yield* subagentOf(NodeId.make(taskId)));
  if (working && isOrchestrationV2WorkActive(working.status)) {
    yield* stopSubagent(working);
    return;
  }
  const task = shell?.pendingBackgroundTasks?.find((each) => each.taskId === taskId);
  if (shell === null || task === undefined) {
    return yield* new BackgroundTaskNotStopped({ message: "It is no longer running." });
  }
  if (isPullRequestWatchTask(task)) {
    const link = shell.pullRequests?.find((each) => pullRequestWatchTaskId(each) === taskId);
    if (link === undefined) return;
    yield* threads.dispatch({
      type: "thread.pull-request.watch",
      commandId,
      threadId,
      ...normalizeThreadPullRequestKey(link),
      watching: false,
    });
    return;
  }
  const { turnItems, providerThreads } = yield* threads.getThreadRecords(
    threadId,
    ["turnItems", "providerThreads"],
    {
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    },
  );
  const item = turnItems.findLast(
    (each) => names(each, taskId) || names(each, task.nativeItemId ?? taskId),
  );
  const subagent = item?.type === "subagent" && (yield* subagentOf(item.subagentId));
  if (subagent && TaskList.endsAlone(subagent)) {
    yield* stopSubagent(subagent);
    return;
  }
  const providerThread = providerThreads.find(
    ({ id }) => id === (item?.providerThreadId ?? shell.activeProviderThreadId),
  );
  const session =
    providerThread?.providerSessionId == null
      ? Option.none()
      : yield* sessions.get(providerThread.providerSessionId);
  if (providerThread === undefined || Option.isNone(session)) {
    return yield* new BackgroundTaskNotStopped({ message: "Its agent is no longer running." });
  }
  if (task.kind === "subagent" || session.value.stopTask === undefined) {
    return yield* notAlone;
  }
  yield* session.value.stopTask({ providerThread, taskId }).pipe(
    Effect.timeout("15 seconds"),
    Effect.mapError(
      (cause) =>
        new BackgroundTaskNotStopped({
          message: "Its agent didn’t stop it. Try again, or stop all of them.",
          cause,
        }),
    ),
  );
});
