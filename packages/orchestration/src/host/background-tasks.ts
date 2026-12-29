import {
  CommandId,
  NodeId,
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

export class BackgroundTaskNotStopped extends Schema.TaggedError<BackgroundTaskNotStopped>()(
  "BackgroundTaskNotStopped",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const names = (item: OrchestrationV2TurnItem, taskId: string) =>
  item.id === taskId ||
  item.nativeItemRef?.nativeId === taskId ||
  (item.type === "subagent" && item.subagentId === taskId);

/** Ends one thing a thread runs in the background. `cancelDelegated` ends a task it delegated. */
export const stop = Effect.fn("BackgroundTasks.stop")(function* <E>(input: {
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly commandId: CommandId;
  readonly cancelDelegated: (taskId: NodeId) => Effect.Effect<unknown, E>;
}) {
  const { threadId, taskId, commandId } = input;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const shell = yield* threads.getThreadShell(threadId);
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
  if (item?.type === "subagent" && item.origin === "app_owned") {
    yield* input.cancelDelegated(item.subagentId);
    return;
  }
  if (item?.type === "subagent" && item.runId !== null && item.driver === "claudeAgent") {
    yield* threads.dispatch({
      type: "subagent.stop",
      commandId,
      threadId,
      runId: item.runId,
      subagentId: item.subagentId,
    });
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
    return yield* new BackgroundTaskNotStopped({
      message: "Its agent can’t stop this one alone. Stop all of them instead.",
    });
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
