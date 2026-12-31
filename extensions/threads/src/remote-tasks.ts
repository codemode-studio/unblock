// Follows the order of T3 Code's apps/server/src/peer/RemoteDelegation.ts (follow, followOnce, lastReply,
// followOne and start) at commit ecc3ba72778f1835c1d6df110f4080e387b8f282,
// https://github.com/pingdotgg/t3code, on this app's links. The follower also sends the task, and a
// question there is read when asked for instead of waking the parent.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { Caller } from "@unblock/contracts/caller";
import {
  CommandId,
  type NodeId,
  type OrchestrationV2Subagent,
  RunId,
  type ThreadId,
} from "@unblock/orchestration-contracts";
import type { DelegatedTask } from "@unblock/orchestration/host/delegated-tasks";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { digest, newId } from "./commands.ts";

const WAIT_SECONDS = 300;
const LOOK_DEADLINE = "5 seconds";
const RETRY_FIRST_MS = 1_000;
const RETRY_MOST_MS = 30_000;
/** Refusals in a row that end a task: fewer can be that machine still loading its extensions. */
const MOST_REFUSALS = 5;
const TEXT_PAGE = 20_000;

const Sent = Schema.Struct({ runId: RunId });
const Waited = Schema.Struct({
  timedOut: Schema.Boolean,
  resultRun: Schema.optional(Schema.Struct({ runId: RunId, status: Schema.String })),
});
const Looked = Schema.Struct({ pendingRequestIds: Schema.Array(Schema.String) });
const Page = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      runId: Schema.NullOr(Schema.String),
      type: Schema.String,
      text: Schema.NullOr(Schema.String),
      nextTextOffset: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
  earlierPosition: Schema.NullOr(Schema.Number),
});

/** The other machine is away for now: asleep, restarting or cut off, maybe in the middle of a call. */
const isAway = (error: { readonly _tag: string; readonly reason?: unknown }) =>
  error._tag === "CallOutcomeUnknown" ||
  (error._tag === "CallNotSent" &&
    (error.reason === "unreachable" || error.reason === "stopping" || error.reason === "busy"));

/** The link itself is gone, which asking again can't change. */
const isGone = (error: { readonly _tag: string }) =>
  error._tag === "LinkNotFound" || error._tag === "CallNotSent";

const endedAs = (status: string) =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

/** A stop here that its thread there hasn't been told of. */
const owesStop = ({ status, remoteChild }: OrchestrationV2Subagent) =>
  remoteChild?.stoppedThere === false ||
  ((status === "cancelled" || status === "interrupted") && remoteChild?.stoppedThere !== true);

const asAgentOf = (threadId: ThreadId): Caller => ({
  who: "agent",
  level: "full-access",
  thread: threadId,
});

/** Runs the tasks this machine's threads delegated to linked ones, and records how each ended. */
export const register = Effect.gen(function* () {
  const links = yield* Machine.Links;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scope = yield* Effect.scope;

  const taskOf = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ subagents }) => subagents.find((task) => task.id === taskId)));

  const complete = (
    { id: taskId, threadId: parentThreadId, remoteChild }: OrchestrationV2Subagent,
    ended: {
      readonly status: ReturnType<typeof endedAs>;
      readonly result: string;
      readonly stoppedThere: "ran-out" | "stopped";
      readonly remoteResultRunId?: RunId;
    },
  ) =>
    threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(newId("command")),
        parentThreadId,
        taskId,
        ...ended,
        ...(ended.stoppedThere === "stopped" && remoteChild?.stopCount !== undefined
          ? { stopCount: remoteChild.stopCount }
          : {}),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.flatMap(taskOf(parentThreadId, taskId), (task) =>
            ended.stoppedThere === "ran-out" && (task === undefined || task.result !== null)
              ? Effect.void
              : Effect.fail(error),
          ),
        ),
      );

  const ask =
    (parentThreadId: ThreadId, machine: string) =>
    <S extends Schema.Top>(command: string, input: object, output: S) =>
      links
        .call(machine, { command, input, caller: asAgentOf(parentThreadId) })
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(output)));

  /** The run's last reply, whole, or for one that failed the error it ended on. */
  const answerOf = Effect.fnUntraced(function* (
    there: ReturnType<typeof ask>,
    threadId: ThreadId,
    run: { readonly runId: string; readonly status: string },
  ) {
    const last = Effect.fnUntraced(function* (view: "messages" | "activity", type: string) {
      let beforePosition: number | null | undefined;
      while (beforePosition !== null) {
        const page: typeof Page.Type = yield* there(
          "threads.read",
          {
            threadId,
            view,
            limit: 100,
            runLimit: 1,
            maxCharsPerItem: TEXT_PAGE,
            ...(beforePosition === undefined ? {} : { beforePosition }),
          },
          Page,
        );
        const item = page.items.findLast((each) => each.type === type && each.runId === run.runId);
        if (item === undefined) {
          beforePosition = page.earlierPosition;
          continue;
        }
        let text = item.text ?? "";
        let textOffset = item.nextTextOffset ?? null;
        while (textOffset !== null) {
          const rest: typeof Page.Type = yield* there(
            "threads.read",
            {
              threadId,
              view,
              itemId: item.itemId,
              textOffset,
              runLimit: 1,
              maxCharsPerItem: TEXT_PAGE,
            },
            Page,
          );
          text += rest.items[0]?.text ?? "";
          textOffset = rest.items[0]?.nextTextOffset ?? null;
        }
        return text;
      }
      return undefined;
    });
    const error = run.status === "failed" ? yield* last("activity", "error") : undefined;
    return error ?? (yield* last("messages", "assistant_message"));
  });

  /** One look at the task there, or one wait on it. True once nothing is left to do for it. */
  const followOnce = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    sent: { runId?: RunId },
  ) {
    const afterSequence = yield* threads.getThreadEventSequence(parentThreadId);
    const task = yield* taskOf(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (task === undefined || remote === undefined) return true;
    const { threadId } = remote;
    const there = ask(parentThreadId, remote.environmentId);
    if (task.result !== null) {
      if (!owesStop(task)) return true;
      // A run that ended by itself left nothing of this task there, only what a person did since.
      if (task.remoteResultRunId === undefined) {
        yield* there("threads.interrupt", { threadId }, Schema.Unknown);
      }
      yield* complete(task, {
        status: endedAs(task.status),
        result: task.result,
        stoppedThere: "stopped",
      });
      return false;
    }
    const runId = (sent.runId ??= (yield* there(
      "threads.send",
      { threadId, text: task.prompt, messageId: `task:${digest(taskId)}` },
      Sent,
    )).runId);
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.id === taskId &&
            event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) => (Option.isSome(ended) ? Effect.undefined : Effect.never)),
      );
    const waited = yield* there(
      "threads.wait",
      { threadId, runId, untilDelegatedWorkSettled: true, timeoutSeconds: WAIT_SECONDS },
      Waited,
    ).pipe(Effect.raceFirst(endedHere));
    const run = waited?.resultRun;
    if (run === undefined) return false;
    const answer = yield* answerOf(there, threadId, run);
    yield* complete(task, {
      status: endedAs(run.status),
      result: answer ?? `(Its thread on ${remote.label} ended without a reply.)`,
      stoppedThere: "ran-out",
      remoteResultRunId: run.runId,
    });
    return false;
  });

  const giveUp = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    reason: string,
  ) {
    const task = yield* taskOf(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return;
    yield* complete(task, {
      status: "failed",
      result: `Lost track of this task, so it may still run on ${task.remoteChild.label}. ${reason}`,
      stoppedThere: "stopped",
    });
  });

  const follow = Effect.fnUntraced(function* (parentThreadId: ThreadId, taskId: NodeId) {
    const sent: { runId?: RunId } = {};
    let refusals = 0;
    let delay = RETRY_FIRST_MS;
    while (true) {
      const looked = yield* Effect.exit(followOnce(parentThreadId, taskId, sent));
      if (Exit.isSuccess(looked)) {
        if (looked.value) return;
        refusals = 0;
        delay = RETRY_FIRST_MS;
        continue;
      }
      if (Exit.hasInterrupts(looked)) return yield* Effect.interrupt;
      const error = Option.getOrUndefined(Exit.findErrorOption(looked));
      if (error === undefined || !isAway(error)) {
        refusals += 1;
        if (refusals >= MOST_REFUSALS || (error !== undefined && isGone(error))) {
          return yield* giveUp(parentThreadId, taskId, error?.message ?? "Following it failed.");
        }
        yield* Effect.logWarning("Could not follow a task on another machine", {
          taskId,
          cause: looked.cause,
        });
      }
      yield* Effect.sleep(delay);
      delay = Math.min(delay * 2, RETRY_MOST_MS);
    }
  });

  const following = new Map<NodeId, { again: boolean }>();

  /** Follows the task until nothing is left to do for it, once however often it is asked. */
  const start = (parentThreadId: ThreadId, taskId: NodeId) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        running.again = true;
        return Effect.void;
      }
      const state = { again: false };
      following.set(taskId, state);
      return follow(parentThreadId, taskId).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.repeat({
          while: () => {
            const { again } = state;
            state.again = false;
            if (!again) following.delete(taskId);
            return again;
          },
        }),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  yield* threads.streamReactorEvents("lifecycle").pipe(
    Stream.runForEach((event) =>
      event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
        ? start(event.threadId, event.payload.id)
        : Effect.void,
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* projections.getOpenRemoteDelegatedTasks.pipe(
    Effect.flatMap(
      Effect.forEach(({ parentThreadId, taskId }) => start(parentThreadId, taskId), {
        discard: true,
      }),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  /** The task with what its thread there waits on, when that machine answers now. */
  const withQuestion = (parentThreadId: ThreadId, task: DelegatedTask) => {
    const remote = task.remoteChild;
    if (remote === undefined || task.workState !== "working") return Effect.succeed(task);
    return ask(parentThreadId, remote.environmentId)(
      "threads.wait",
      { threadId: remote.threadId, timeoutSeconds: 0 },
      Looked,
    ).pipe(
      Effect.timeout(LOOK_DEADLINE),
      Effect.map(({ pendingRequestIds }) =>
        pendingRequestIds.length === 0
          ? task
          : {
              ...task,
              hasPendingQuestion: true,
              next: `It waits for an answer or an approval on ${remote.label}. Ask the user to open thread ${remote.threadId} there and answer it.`,
            },
      ),
      Effect.orElseSucceed(() => task),
    );
  };

  return { start, withQuestion };
});

export type RemoteTasks = Effect.Success<typeof register>;
