import { AskedFrom, type Caller } from "@unblock/contracts/caller";
import {
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@unblock/orchestration-contracts";
import type * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import {
  ACTIVE_RUN_STATUSES,
  isActiveRun,
} from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Collection, Command, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const KEPT_PER_THREAD = 200;

/** Who asked for the run that a message, or an answer to its agent, reached. */
const Ask = Schema.Struct({
  /** The message, the run that was answered, or the task whose thread was asked. */
  id: Schema.String,
  threadId: Schema.String,
  from: Schema.NullOr(AskedFrom),
  at: Schema.Number,
});
const Asks = Collection.make("asks", { schema: Ask, key: "id", indexes: ["threadId"] });

type Projections = Pick<
  ProjectionStore.ProjectionStoreV2["Service"],
  "getMessagesById" | "getThreadRecords"
>;

const limitedIn = (asks: ReadonlyArray<typeof Ask.Type>) =>
  asks.find(({ from }) => from !== null)?.from ?? undefined;

const startOf = (run: OrchestrationV2Run) =>
  run.startedAt?.epochMilliseconds ?? Number.POSITIVE_INFINITY;

/** The runs that started, the last first: a queued one can start after one with a higher ordinal. */
const byStart = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs
    .filter((run) => run.startedAt !== null || isActiveRun(run))
    .toSorted((a, b) =>
      startOf(a) === startOf(b) ? b.ordinal - a.ordinal : startOf(b) - startOf(a),
    );

/** The task a delegated thread carries out, as its parent's runs name it. */
export const taskOf = (threadId: ThreadId) => threadId.replace(/^thread:/, "node:");

/**
 * Remembers which runs a paired device below full access asked for, so their agent reaches no
 * other machine. A run nobody noted belongs to whoever asked for the one it goes on from: the one
 * that delegated the tasks that woke it, or the one before it.
 */
export const make = Effect.gen(function* () {
  const kept = yield* Store.collection(Asks);
  return {
    /** Notes it before the message is sent, so no run ever starts without it. */
    note: (threadId: ThreadId, id: string, caller: Caller) =>
      Effect.gen(function* () {
        const from = caller.askedFrom ?? null;
        const before = yield* kept.query({ threadId });
        if (from === null && before.length === 0) return;
        yield* kept.put({ id, threadId, from, at: yield* Clock.currentTimeMillis });
        const oldest = before
          .filter((each) => each.id !== id)
          .toSorted((a, b) => b.at - a.at)
          .slice(KEPT_PER_THREAD - 1)
          .map((each) => each.id);
        yield* Effect.forEach(oldest, kept.delete, { discard: true });
      }).pipe(
        Effect.mapError(
          ({ message }) =>
            new Command.Failure({
              reason: `Unblock couldn't note who asked for this, so nothing was sent. Try again. ${message}`,
            }),
        ),
      ),
    forget: (threadId: ThreadId) =>
      kept.query({ threadId }).pipe(
        Effect.flatMap((all) =>
          Effect.forEach(all, (each) => kept.delete(each.id), { discard: true }),
        ),
        Effect.ignore,
      ),
    /** Who asked for what the thread's agent does now, or "unknown" when that can't be read. */
    of: (projections: Projections, threadId: ThreadId) =>
      Effect.gen(function* () {
        const asks = yield* kept.query({ threadId });
        if (asks.length === 0) return undefined;
        const messages = yield* projections.getMessagesById(
          threadId,
          asks.map((each) => MessageId.make(each.id)),
        );
        const noted = Map.groupBy(asks, ({ id }) => messages.get(MessageId.make(id))?.runId ?? id);
        const active = yield* projections.getThreadRecords(threadId, ["runs"], {
          runStatuses: ACTIVE_RUN_STATUSES,
        });
        const now = byStart(active.runs)[0];
        const direct = now === undefined ? undefined : noted.get(now.id);
        if (direct !== undefined) return limitedIn(direct);

        const runs = byStart((yield* projections.getThreadRecords(threadId, ["runs"])).runs);
        const passed = new Set<RunId>();
        let run = runs[0];
        while (run !== undefined && !passed.has(run.id)) {
          passed.add(run.id);
          const own = noted.get(run.id);
          if (own !== undefined) return limitedIn(own);
          const { userMessageId } = run;
          const woken = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
            userMessageId,
          )?.delegatedCompletion;
          const tasks = woken?.taskIds.flatMap((id) => noted.get(id) ?? []) ?? [];
          const limited = limitedIn(tasks);
          if (limited !== undefined) return limited;
          const goesOn =
            woken?.parentRunId ??
            run.restartContinuationOfRunId ??
            run.usageLimitContinuationOfRunId ??
            run.manualContinuationOfRunId;
          const before = runs[runs.indexOf(run) + 1];
          run = goesOn === undefined ? before : (runs.find(({ id }) => id === goesOn) ?? before);
        }
        return undefined;
      }).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning("Could not read who asked for a thread's run", error),
            "unknown" as const,
          ),
        ),
      ),
  };
});
export type Asked = Effect.Success<typeof make>;
