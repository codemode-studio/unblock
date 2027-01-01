// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/background/KeepAwake.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationV2DomainEvent } from "@unblock/orchestration-contracts/orchestrationV2";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";

// Bridges gaps between back-to-back runs, so a long-idle machine does not sleep mid-queue.
const RELEASE_GRACE = Duration.seconds(60);

// Events that can change whether a run, native subagent, background task or watch is holding work.
const workEvents: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "provider-thread.updated",
  "subagent.updated",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  // Carries a pull request unlink made through `thread.metadata.update`.
  "thread.metadata-updated",
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.deleted",
]);

/**
 * Runs `hold` while `wanted` is true and for `grace` after it turns false; a true inside the
 * grace keeps the same hold. `hold` runs until interrupted.
 */
export const holdWhileWanted = <E, R>(
  wanted: Stream.Stream<boolean, E, R>,
  hold: Effect.Effect<void>,
  grace: Duration.Input = RELEASE_GRACE,
) =>
  wanted.pipe(
    Stream.changes,
    Stream.switchMap((on) =>
      on ? Stream.succeed(true) : Stream.fromEffect(Effect.as(Effect.sleep(grace), false)),
    ),
    Stream.changes,
    Stream.switchMap((on) => (on ? Stream.fromEffect(hold) : Stream.empty)),
    Stream.runDrain,
  );

// Reads, the event subscription and the inhibitor retry until they succeed; the cap keeps a
// host without an inhibitor (e.g. no logind) from retrying and warning constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);
const retryWithBackoff =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning(message, { cause })),
      // oxlint-disable-next-line un/no-unbounded-retry -- background supervisor: reads, the event subscription and the inhibitor must come back; the capped backoff runs until the service's fiber is interrupted
      Effect.retry(backoff),
    );

// Background work `backgroundWorkHoldsCompletion` holds a thread for, or a running native subagent.
const backgroundWork = (sql: SqlClient.SqlClient) => sql`
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider_thread
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
        WHERE (CASE WHEN json_valid(provider_thread.payload_json)
               THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
               ELSE 0 END)
          -- Recovery skips deleted threads, so their pending tasks are never cleared.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS owner
            WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
          )
          AND EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(provider_thread.payload_json)
              THEN provider_thread.payload_json ELSE '{}' END,
              '$.pendingBackgroundTasks'
            ) AS task
            WHERE json_extract(task.value, '$.awaited') = 1
              OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
          )
      )
      -- Claude's background agents outlive their run without appearing in pendingBackgroundTasks.
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents AS agent
          INDEXED BY orchestration_v2_projection_subagents_running_native_idx
        JOIN orchestration_v2_projection_threads AS owner ON owner.thread_id = agent.thread_id
        WHERE agent.origin = 'provider_native' AND agent.status = 'running'
          AND owner.deleted_at IS NULL AND owner.archived_at IS NULL
      )
`;

/**
 * Whether a provider CLI may be in use: a run, including one waiting on a person, or background
 * work. Unlike keep-awake, a pull request watch does not count.
 */
export const hasProviderWork = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly active: number }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          -- A held message waits until the queue resumes.
          AND NOT (status = 'queued' AND json_valid(payload_json)
            AND json_extract(payload_json, '$.queueHeld') IS 1)
      )
      OR ${backgroundWork(sql)}
    ) AS active
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0]?.active === 1;
});

/** Whether this server has active work, read again on every event that can change it. */
export const activeWork = Effect.fn("KeepAwake.activeWork")(function* (
  check: typeof hasProviderWork,
) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const sql = yield* SqlClient.SqlClient;
  const hasWork = check.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    retryWithBackoff("keep-awake could not read active work"),
  );
  // Read the cursor before the snapshot so a run changing in between is replayed, not missed.
  return Stream.unwrap(
    events.latestApplicationSequence.pipe(
      retryWithBackoff("keep-awake could not read the event cursor"),
      Effect.map((afterSequence) => {
        const runningAgents = new Set<string>();
        return Stream.concat(
          Stream.succeed(undefined),
          // Filter before the live buffer so streaming message updates are never queued or sized.
          events
            .streamProjectedApplicationEvents({
              afterSequence,
              filter: (stored) => "event" in stored && workEvents.has(stored.event.type),
              project: (stored) => ({
                sequence: stored.sequence,
                agent:
                  "event" in stored && stored.event.type === "subagent.updated"
                    ? {
                        id: stored.event.payload.id,
                        running: stored.event.payload.status === "running",
                      }
                    : undefined,
              }),
            })
            .pipe(
              // An agent also updates on every progress note; only starting or ending changes work.
              Stream.filter(({ agent }) => {
                if (agent === undefined) return true;
                if (!agent.running) {
                  runningAgents.delete(agent.id);
                  return true;
                }
                const started = !runningAgents.has(agent.id);
                runningAgents.add(agent.id);
                return started;
              }),
            ),
        );
      }),
    ),
  ).pipe(
    Stream.mapEffect(() => hasWork),
    // A failed subscription resubscribes, which re-reads the cursor and the snapshot.
    Stream.tapCause((cause) => Effect.logWarning("keep-awake event stream failed", { cause })),
    Stream.retry(backoff),
  );
});
