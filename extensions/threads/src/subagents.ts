import { NonNegativeInt, ThreadId } from "@unblock/orchestration-contracts";
import * as TaskList from "@unblock/orchestration/host/task-list";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import { Command, Stream as UnblockStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Drive } from "./commands.ts";

const CHANGES_AT_ONCE = 256;

const Parents = Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String }));

const Lineage = Command.make("threads.lineage", {
  title: "Read a thread's parents and subagents",
  description:
    "The threads a subagent's thread descends from, outermost first, and the subagents this thread started, last changed first: the tasks it delegated and its agent's own. Long prompts, progress and results are cut short; threads.read reads a childThreadId in full.",
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({
    parents: Parents,
    subagents: Schema.Array(TaskList.ListedSubagent),
    total: NonNegativeInt,
  }),
});

const Subagents = UnblockStream.make("threads.subagents", {
  title: "A thread's subagents",
  description:
    "The subagents a thread started and those they started in turn, each under the threadId that started it, and the one the thread itself works as, whose childThreadId is the thread. First at most 200 of them, those at work first, with the thread's parents, then each one that starts or changes. Long prompts, progress and results are cut short.",
  access: "read",
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId }),
  item: Schema.Struct({
    parents: Schema.optional(Parents),
    subagents: Schema.Array(TaskList.ListedSubagent),
  }),
});

export const register = Effect.fnUntraced(function* ({ threadRecord, failure }: Drive) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;

  const parentsOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const parents: Array<(typeof Parents.Type)[number]> = [];
    let { lineage } = yield* threadRecord(threadId);
    while (lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null) {
      const parent = yield* threadRecord(lineage.parentThreadId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (parent === null || parents.some((each) => each.threadId === parent.id)) break;
      parents.unshift({ threadId: parent.id, title: parent.title });
      lineage = parent.lineage;
    }
    return parents;
  });

  yield* Command.handle(Lineage, ({ threadId }) =>
    Effect.gen(function* () {
      const parents = yield* parentsOf(threadId);
      const listed = yield* TaskList.subagentsOf(threadId).pipe(Effect.mapError(failure));
      return { parents, ...listed };
    }),
  );

  yield* UnblockStream.handle(Subagents, ({ threadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const afterSequence = yield* events.latestApplicationSequence;
        const parents = yield* parentsOf(threadId);
        const { members, subagents } = yield* TaskList.familyOf(threadId);
        const ids = new Set(members.map(({ id }) => id));
        const threadIds = new Set([
          threadId,
          ...members.flatMap(({ childThreadId }) => childThreadId ?? []),
        ]);
        const undoneRuns = new Set(
          subagents.flatMap(({ undone, runId }) => (undone && runId !== null ? [runId] : [])),
        );
        const changed = threads
          .streamStoredEventsFrom({ eventType: "subagent.updated", afterSequence })
          .pipe(
            Stream.filterMap(({ event }) => {
              if (event.type !== "subagent.updated") return Result.failVoid;
              const { payload } = event;
              if (
                !threadIds.has(payload.threadId) &&
                !ids.has(payload.parentNodeId) &&
                payload.childThreadId !== threadId
              )
                return Result.failVoid;
              ids.add(payload.id);
              if (payload.childThreadId !== null) threadIds.add(payload.childThreadId);
              const isUndone = payload.runId !== null && undoneRuns.has(payload.runId);
              return Result.succeed({
                ...TaskList.listed(payload),
                ...(isUndone && { undone: isUndone }),
              });
            }),
          );
        const undone = threads
          .streamStoredEventsFrom({ eventType: "run.updated", afterSequence })
          .pipe(
            Stream.filterMap(({ event }) => {
              if (event.type !== "run.updated" || event.payload.status !== "rolled_back")
                return Result.failVoid;
              undoneRuns.add(event.payload.id);
              return Result.succeed(event.payload.id);
            }),
            Stream.mapEffect((runId) => TaskList.subagentsOfRun(runId, ids)),
            Stream.flatMap((started) => Stream.fromIterable(started.subagents)),
          );
        const changes = Stream.merge(changed, undone).pipe(
          Stream.groupedWithin(CHANGES_AT_ONCE, "50 millis"),
          Stream.map((together) => ({
            subagents: [...new Map(together.map((each) => [each.id, each])).values()],
          })),
        );
        return Stream.concat(Stream.succeed({ parents, subagents }), changes).pipe(
          Stream.mapAccum(
            () => 0,
            (sequence, item) => [sequence + 1, [{ sequence: sequence + 1, item }]] as const,
          ),
        );
      }),
    ).pipe(Stream.mapError(failure)),
  );
});
