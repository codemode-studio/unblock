import { rank } from "@unblock/contracts/caller";
import {
  CommandId,
  NonNegativeInt,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Subagent,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import { modelSelectionCommandType } from "@unblock/orchestration-shared/model";
import * as ThreadManagementService from "@unblock/orchestration/orchestration-v2/ThreadManagementService";
import {
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "@unblock/orchestration/orchestration-v2/threadHistoryPaging";
import { buildBoundedThreadStreamSnapshot } from "@unblock/orchestration/orchestration-v2/ThreadStream";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { atLeast, type Drive, newId, notMoved, notOwnAgent, refuse } from "./commands.ts";
import { AgentModelSelection } from "./workspaces.ts";
import type * as Provider from "./provider.ts";

export const HISTORY_PAGE_MAX_BYTES = 256 * 1024;

const SetModel = Command.make("threads.setModel", {
  title: "Change a thread's model",
  description:
    "Sets the agent and model a thread's next turns run with, from threads.providers. Switching to another agent starts its next turn in a new session there that is given the conversation so far, and is refused while a run is in progress.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId, modelSelection: AgentModelSelection }),
  output: OrchestrationV2DispatchCommandResult,
});

const SetAccessMode = Command.make("threads.setAccessMode", {
  title: "Change a thread's access mode",
  description:
    "Sets the access mode a thread's agent works at from its next turn. Raising it needs the new mode's level and is never done by a thread's agent; anyone who may drive the thread may lower it. newSession says the agent can't change mode within a session, so its session ends and its next turn starts a new one; for such an agent the change is refused while a run is in progress.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId, accessMode: RuntimeMode }),
  output: Schema.Struct({
    sequence: OrchestrationV2DispatchCommandResult.fields.sequence,
    newSession: Schema.Boolean,
  }),
});

const History = Command.make("threads.history", {
  title: "Read a thread's older history",
  description: `The page of a thread's timeline just before cursor, oldest item first: pass historyCursor from the threads.thread snapshot, then each page's nextCursor while hasMoreHistory. Without cursor it starts where that snapshot ends. A page holds at most ${HISTORY_PAGE_MAX_BYTES} bytes of items.`,
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId, cursor: Schema.optional(TrimmedNonEmptyString) }),
  output: Schema.Struct({
    snapshotSequence: NonNegativeInt,
    items: Schema.Array(OrchestrationV2ProjectedTurnItem),
    subagents: Schema.Array(OrchestrationV2Subagent),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
  }),
});

type Row = OrchestrationV2ProjectedTurnItem;

const bytesOf = (row: Row) => Buffer.byteLength(JSON.stringify(row));

/** The newest rows of a page that fit the cap, and a cursor before the oldest kept when any were cut. */
const fitPage = (rows: ReadonlyArray<Row>, snapshotSequence: number) => {
  let bytes = 0;
  let start = rows.length;
  while (start > 0) {
    const next = bytes + bytesOf(rows[start - 1]!);
    if (start < rows.length && next > HISTORY_PAGE_MAX_BYTES) break;
    bytes = next;
    start -= 1;
  }
  const oldest = rows[start];
  if (start === 0 || oldest === undefined) return { items: rows, cut: null };
  return {
    items: rows.slice(start),
    cut: TrimmedNonEmptyString.make(
      encodeThreadHistoryCursor({
        snapshotSequence,
        sourceThreadId: oldest.sourceThreadId,
        sourceItemId: oldest.sourceItemId,
        position: oldest.position,
        ordinal: oldest.visibility === "local" ? oldest.item.ordinal : undefined,
      }),
    ),
  };
};

const givenFor = (threadId: ThreadId, cursor: string) => {
  try {
    return decodeThreadHistoryCursor(cursor).st === threadId;
  } catch {
    return false;
  }
};

const switchesModeInSession = (agents: ReadonlyArray<Provider.Descriptor>, instanceId: string) =>
  agents.some(
    (agent) =>
      agent.id === instanceId &&
      agent.available &&
      agent.capabilities.sessions.supportsRuntimeModeSwitchInSession,
  );

export const register = Effect.fnUntraced(function* (
  { mayDrive, dispatch, failure, checkModel, tasksBelow, threadRecord }: Drive,
  agents: Effect.Effect<ReadonlyArray<Provider.Descriptor>>,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;

  yield* Command.handle(SetModel, ({ threadId, modelSelection }, caller) =>
    Effect.gen(function* () {
      const thread = yield* mayDrive(caller, threadId, "changing its model");
      yield* notMoved(thread, "changing its model");
      yield* checkModel(modelSelection);
      return yield* dispatch({
        type: modelSelectionCommandType(thread.providerInstanceId, modelSelection),
        commandId: CommandId.make(newId("command")),
        threadId,
        modelSelection,
      });
    }),
  );

  yield* Command.handle(SetAccessMode, ({ threadId, accessMode }, caller) =>
    Effect.gen(function* () {
      const thread = yield* mayDrive(caller, threadId, "changing its access mode");
      yield* notMoved(thread, "changing its access mode");
      if (rank(accessMode) > rank(thread.runtimeMode)) {
        yield* notOwnAgent(caller, threadId, "raise the access mode of");
        if (caller.thread !== undefined) {
          return yield* refuse(
            `A thread's agent cannot raise another thread's access mode; the person using Unblock does.`,
          );
        }
        yield* atLeast(caller, accessMode, `Raising thread ${threadId} to ${accessMode}`);
      }
      const newSession = !switchesModeInSession(yield* agents, thread.modelSelection.instanceId);
      if (newSession) {
        const { runs } = yield* threads
          .getProjectThreadRecords({ projectId: thread.projectId, threadId }, ["runs"], {
            runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
          })
          .pipe(Effect.mapError(failure));
        if (runs.some(ThreadManagementService.isActiveRun)) {
          return yield* refuse(
            `Thread ${threadId}'s agent can't change its access mode within a session, and changing it now would stop the running turn. Change it once the run ends.`,
          );
        }
      }
      const { sequence } = yield* dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(newId("command")),
        threadId,
        runtimeMode: accessMode,
      });
      if (rank(accessMode) < rank(thread.runtimeMode)) {
        for (const taskId of yield* tasksBelow(threadId)) {
          const task = yield* threadRecord(taskId);
          if (task.deletedAt !== null || rank(task.runtimeMode) <= rank(accessMode)) continue;
          yield* dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(newId("command")),
            threadId: taskId,
            runtimeMode: accessMode,
          });
        }
      }
      return { sequence, newSession };
    }),
  );

  yield* Command.handle(History, ({ threadId, cursor }) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      if (cursor !== undefined && !givenFor(threadId, cursor)) {
        return yield* refuse(
          `That cursor is not one threads.thread or threads.history gave for thread ${threadId}.`,
        );
      }
      const from =
        cursor ??
        buildBoundedThreadStreamSnapshot(
          yield* threads
            .getThreadSnapshotWindow(threadId, { rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT })
            .pipe(Effect.mapError(failure)),
        ).historyCursor;
      if (from === null || from === undefined) {
        return {
          snapshotSequence: yield* threads
            .getThreadEventSequence(threadId)
            .pipe(Effect.mapError(failure)),
          items: [],
          subagents: [],
          nextCursor: null,
          hasMoreHistory: false,
        };
      }
      const page = yield* threads
        .getThreadHistoryPage(threadId, from)
        .pipe(Effect.mapError(failure));
      const { items, cut } = fitPage(page.items, page.snapshotSequence);
      const subagentIds = new Set(
        items.flatMap(({ item }) => (item.type === "subagent" ? [item.subagentId] : [])),
      );
      return {
        snapshotSequence: page.snapshotSequence,
        items,
        subagents: (page.subagents ?? []).filter((subagent) => subagentIds.has(subagent.id)),
        nextCursor: cut ?? page.nextCursor,
        hasMoreHistory: cut !== null || page.hasMoreHistory,
      };
    }),
  );
});
