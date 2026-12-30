// What threads' storage holds and the cleanup that removes what nothing can reach. The purge of a
// deleted thread's content and the event history prune are upstream's
// apps/server/src/orchestration-v2/ProjectionMaintenance.ts; giving free pages back follows the
// reclaim in upstream's apps/server/src/persistence/DatabaseStorage.ts at commit 84a68cf2d.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { ThreadId } from "@unblock/orchestration-contracts";
import { DATABASE_COMPACTION_RECOMMENDED_BYTES } from "@unblock/orchestration-contracts/settings";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ProjectionMaintenance from "../orchestration/ProjectionMaintenance.ts";

/** What one pass may do at most; whatever is left waits for the next one. */
export interface Limits {
  readonly threads: number;
  readonly files: number;
  readonly pages: number;
  readonly time: Duration.Duration;
}

export const PASS_LIMITS: Limits = {
  threads: 20,
  files: 500,
  pages: 8192,
  time: Duration.seconds(30),
};

/** A file no thread can reach is removed only once it is this old, so a thread being made or arriving keeps its files. */
export const ORPHAN_AGE = Duration.days(1);
/** A batch doubles while it holds the writer for under half the target and halves above it. */
const RECLAIM_MIN_BATCH_PAGES = 4;
const RECLAIM_MAX_BATCH_PAGES = 64;
const RECLAIM_BATCH_TARGET_MS = 4;
/** Resting three times as long as a batch took holds the writer a quarter of the time. */
const RECLAIM_REST_FACTOR = 3;
const RECLAIM_MIN_REST_MS = 2;
/** Giving back a page can walk the whole free list. This holds the list of about 16 GiB. */
const BACKLOG_CACHE_KIB = 16 * 1024;
/** Below this, old tool calls cost too little to delete. */
export const STEPS_KEPT_BELOW_BYTES = 1024 ** 3;
/** What `nodeSqliteClient` gives every connection of the store. */
const BUSY_TIMEOUT_MS = 5000;
/** A thread whose purge failed or that something still reads waits this long, doubling each time. */
export const RETRY_AFTER = Duration.hours(2);
export const RETRY_AT_MOST = Duration.days(1);
const FILE_BATCH = 64;
export const NO_STEPS_PRUNED = { deletedSteps: 0, trimmedSteps: 0 };

export interface Folders {
  /** The folder everything below lives in; nothing outside it is ever removed. */
  readonly root: string;
  readonly databasePath: string;
  readonly attachmentsDir: string;
}

export interface Report {
  readonly database: {
    readonly bytes: number;
    readonly walBytes: number;
    readonly conversationBytes: number;
    readonly eventHistoryBytes: number;
    readonly searchIndexBytes: number;
    readonly bookkeepingBytes: number;
    readonly freeBytes: number;
  };
  readonly attachments: { readonly files: number; readonly bytes: number };
  readonly handoffBytes: number;
  readonly worktrees: number;
  readonly cleanup: {
    readonly threadsToPurge: number;
    readonly threadsKept: number;
    readonly orphanedFiles: number;
    readonly orphanedBytes: number;
    readonly reclaimableBytes: number;
  };
}

export interface Cleaned {
  readonly purgedThreads: number;
  readonly purgedRows: number;
  readonly removedFiles: number;
  readonly removedBytes: number;
  readonly reclaimedBytes: number;
  readonly milliseconds: number;
  /** False when a limit or a failure stopped the pass before everything it found was done. */
  readonly finished: boolean;
  readonly failures: ReadonlyArray<string>;
}

/** Message receipts survive the purge of a deleted thread’s runs and messages. */
export const hasAcceptedMessage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (threadId: ThreadId) =>
    sql`
      SELECT 1 FROM orchestration_command_receipts
      WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
        AND command_type = 'message.dispatch' AND status = 'accepted'
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );
});

const categoryOf = (table: string) =>
  table === "orchestration_events"
    ? "eventHistory"
    : table.startsWith("orchestration_v2_message_search")
      ? "searchIndex"
      : table.startsWith("orchestration_v2_projection_") ||
          table === "orchestration_v2_turn_item_positions" ||
          table === "mcp_app_model_context"
        ? "conversation"
        : "bookkeeping";

const statOf = (path: string) => Effect.promise(() => NodeFS.lstat(path).catch(() => undefined));

const entriesOf = (folder: string) =>
  Effect.promise(() => NodeFS.readdir(folder).catch(() => [] as Array<string>));

const realInside = (root: string, target: string) =>
  Effect.promise(async () => {
    try {
      const realRoot = await NodeFS.realpath(root);
      const real = await NodeFS.realpath(target);
      return real === realRoot || real.startsWith(`${realRoot}${NodePath.sep}`) ? real : null;
    } catch {
      return null;
    }
  });

const sizeOf = (target: string): Effect.Effect<number> =>
  Effect.flatMap(statOf(target), (stat) => {
    if (stat === undefined) return Effect.succeed(0);
    if (!stat.isDirectory()) return Effect.succeed(stat.size);
    return entriesOf(target).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(entries, (entry) => sizeOf(NodePath.join(target, entry)), {
          concurrency: FILE_BATCH,
        }),
      ),
      Effect.map((sizes) => sizes.reduce((sum, size) => sum + size, 0)),
    );
  });

const subfolders = (folder: string) =>
  Effect.promise(() =>
    NodeFS.readdir(folder, { withFileTypes: true })
      .then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name))
      .catch(() => [] as Array<string>),
  );

/** The attachment id a stored file belongs to, as upstream's attachment store names files. */
const attachmentIdOf = (entry: string) => {
  const stored =
    entry.endsWith(".txt") && entry.slice(0, -4).includes(".") ? entry.slice(0, -4) : entry;
  const dot = stored.lastIndexOf(".");
  return dot <= 0 ? null : stored.slice(0, dot);
};

interface StoredFile {
  readonly path: string;
  readonly bytes: number;
  /** The thread segment of a file no thread can reach and old enough to remove, else null. */
  readonly orphanOf: string | null;
}

/**
 * A regular file directly in the attachments folder, never a link; its thread's segment when
 * that thread is gone or purged and the file is old enough that no thread being made or arriving
 * can claim it.
 */
const storedFile = (
  directory: string,
  entry: string,
  reachable: ReadonlySet<string>,
  now: number,
) =>
  Effect.map(statOf(NodePath.join(directory, entry)), (stat): StoredFile | null => {
    if (stat === undefined || !stat.isFile()) return null;
    const id = attachmentIdOf(entry);
    const segment = id === null ? null : parseThreadSegmentFromAttachmentId(id);
    const orphanOf =
      segment === null ||
      segment === PENDING_ATTACHMENT_THREAD_SEGMENT ||
      reachable.has(segment) ||
      now - stat.mtimeMs < Duration.toMillis(ORPHAN_AGE)
        ? null
        : segment;
    return { path: NodePath.join(directory, entry), bytes: stat.size, orphanOf };
  });

const storedFiles = (
  directory: string,
  entries: ReadonlyArray<string>,
  reachable: ReadonlySet<string>,
  now: number,
) =>
  Effect.forEach(entries, (entry) => storedFile(directory, entry, reachable, now), {
    concurrency: FILE_BATCH,
  }).pipe(Effect.map((files) => files.filter((file) => file !== null)));

const messageOf = (cause: Cause.Cause<unknown>) => {
  const parts: Array<string> = [];
  let error: unknown = Cause.squash(cause);
  while (error instanceof Error && parts.length < 4) {
    if (error.message !== "") parts.push(error.message);
    error = error.cause;
  }
  return parts.length === 0 ? String(Cause.squash(cause)) : parts.join(": ");
};

export const make = Effect.fn("StorageMaintenance.make")(function* (folders: Folders) {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const placeholder = ProjectionMaintenance.DELETED_THREAD_TITLE;
  /** Threads an automatic pass leaves until `retryAt`, kept in memory, so a restart tries each once. */
  const waiting = new Map<string, { readonly times: number; readonly retryAt: number }>();
  let fileCursor = "";

  const pragma = (name: string) =>
    sql
      .unsafe<Record<string, number>>(`PRAGMA ${name}`)
      .pipe(Effect.map((rows) => Number(Object.values(rows[0] ?? {})[0] ?? 0)));

  const eventsOfThread = sql`
    SELECT 1 FROM orchestration_events
      INDEXED BY idx_orchestration_events_agent_stream_sequence
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND stream_id = thread.thread_id
  `;

  /** Deleted threads with something their purge removes, by upstream's sweep in `purgeableThreads`. */
  const leftovers = sql<{ readonly thread_id: string }>`
    SELECT thread.thread_id FROM orchestration_v2_projection_threads AS thread
    WHERE thread.deleted_at IS NOT NULL AND ${sql.or([
      sql`thread.title <> ${placeholder}`,
      sql`EXISTS (${eventsOfThread}
        AND event_type IN ('thread.created', 'thread.deleted')
        AND json_extract(payload_json, '$.title') IS NOT ${placeholder})`,
      sql`json_type(thread.payload_json, '$.guestShare') IS NOT NULL`,
      sql`EXISTS (${eventsOfThread}
        AND event_type NOT IN ('thread.created', 'thread.deleted')
        AND NOT (event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'))`,
      sql`EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS effect
        WHERE effect.thread_id = thread.thread_id
          AND effect.effect_type <> 'thread-content.purge'
          AND (
            effect.status IN ('succeeded', 'cancelled')
            OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
          )
      )`,
      ...ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES.map(
        (table) => sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = thread.thread_id)`,
      ),
    ])}
    ORDER BY thread.thread_id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map((row) => row.thread_id)),
  );

  /**
   * Which of `threadIds` the purge keeps, by upstream's checks in `purgeableThreads`: shown by a
   * live thread through a run fork or a pending merge-back, read by pending work, or a task whose
   * parent is alive.
   */
  const held = (threadIds: ReadonlyArray<string>) =>
    threadIds.length === 0
      ? Effect.succeed(new Set<string>())
      : sql<{ readonly thread_id: string }>`
          WITH RECURSIVE shown(thread_id) AS (
            SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
            UNION
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            JOIN orchestration_v2_projection_threads AS target
              ON target.thread_id = transfer.target_thread_id
            WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
              AND target.deleted_at IS NULL
            UNION
            SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId')
            FROM shown
            JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
            WHERE json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
          )
          SELECT thread.thread_id FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id IN ${sql.in(threadIds)} AND (
            thread.thread_id IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS effect
              WHERE effect.thread_id = thread.thread_id
                AND effect.status IN ('pending', 'running')
                AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents AS task
              JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
              WHERE task.child_thread_id = thread.thread_id
                AND task.status IN ('idle', 'pending', 'running', 'waiting')
                AND parent.deleted_at IS NULL
            )
          )
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
        );

  /** The attachment segments of every thread that may still show its files. */
  const reachableSegments = sql<{ readonly thread_id: string; readonly gone: number }>`
    SELECT thread.thread_id,
      thread.deleted_at IS NOT NULL
        AND thread.title = ${placeholder}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS message
          WHERE message.thread_id = thread.thread_id
        ) AS gone
    FROM orchestration_v2_projection_threads AS thread
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => {
      const reachable = new Set<string>();
      for (const row of rows) {
        const segment = toSafeThreadAttachmentSegment(row.thread_id);
        if (segment !== null && row.gone === 0) reachable.add(segment);
      }
      return reachable;
    }),
  );

  const attachmentsFolder = realInside(folders.root, folders.attachmentsDir);

  /** Bytes by kind, one table or index at a time, so no read holds the database for long. */
  const usedBytes = Effect.gen(function* () {
    const objects = yield* sql<{ readonly name: string; readonly table_name: string | null }>`
      SELECT name, tbl_name AS table_name FROM sqlite_schema
      WHERE type IN ('table', 'index') AND rootpage > 0
    `.pipe(NodeSqliteClient.readOnly);
    const categories = { conversation: 0, eventHistory: 0, searchIndex: 0, bookkeeping: 0 };
    for (const object of objects) {
      const [row] = yield* sql<{ readonly bytes: number | null }>`
        SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name = ${object.name} AND aggregate = TRUE
      `.pipe(NodeSqliteClient.readOnly);
      categories[categoryOf(object.table_name ?? object.name)] += row?.bytes ?? 0;
      yield* Effect.yieldNow;
    }
    return categories;
  });

  const report = Effect.gen(function* () {
    const pageSize = yield* pragma("page_size");
    const pages = yield* pragma("page_count");
    const free = yield* pragma("freelist_count");
    const categories = yield* usedBytes;

    const now = yield* Clock.currentTimeMillis;
    const directory = yield* attachmentsFolder;
    const reachable = yield* reachableSegments;
    const files =
      directory === null
        ? []
        : yield* storedFiles(directory, yield* entriesOf(directory), reachable, now);
    const orphaned = files.filter((file) => file.orphanOf !== null);
    const deleted = yield* leftovers;
    const kept = yield* held(deleted);
    const worktrees = NodePath.join(folders.root, "worktrees");
    const repositories = yield* subfolders(worktrees);
    const perRepository = yield* Effect.forEach(repositories, (repository) =>
      subfolders(NodePath.join(worktrees, repository)),
    );
    return {
      database: {
        bytes: pages * pageSize,
        walBytes: yield* sizeOf(`${folders.databasePath}-wal`),
        conversationBytes: categories.conversation,
        eventHistoryBytes: categories.eventHistory,
        searchIndexBytes: categories.searchIndex,
        bookkeepingBytes: categories.bookkeeping,
        freeBytes: free * pageSize,
      },
      attachments: {
        files: files.length,
        bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      },
      handoffBytes: yield* sizeOf(NodePath.join(folders.root, "handoff")),
      worktrees: perRepository.reduce((sum, names) => sum + names.length, 0),
      cleanup: {
        threadsToPurge: deleted.length - kept.size,
        threadsKept: kept.size,
        orphanedFiles: orphaned.length,
        orphanedBytes: orphaned.reduce((sum, file) => sum + file.bytes, 0),
        reclaimableBytes: free * pageSize,
      },
    } satisfies Report;
  });

  /** Holds background work to a tenth of the time it runs, as upstream's compaction does. */
  const dutyCycle = Effect.gen(function* () {
    let sliceStarted = yield* Clock.currentTimeMillis;
    return Effect.gen(function* () {
      const elapsed = (yield* Clock.currentTimeMillis) - sliceStarted;
      if (elapsed < 25) return;
      yield* Effect.sleep(Duration.millis(elapsed * 9));
      sliceStarted = yield* Clock.currentTimeMillis;
    });
  });

  const waitLonger = (threadId: string, now: number) => {
    const times = (waiting.get(threadId)?.times ?? 0) + 1;
    const wait = Math.min(
      Duration.toMillis(RETRY_AFTER) * 2 ** (times - 1),
      Duration.toMillis(RETRY_AT_MOST),
    );
    waiting.set(threadId, { times, retryAt: now + wait });
  };

  interface Pass {
    readonly limits: Limits;
    readonly deadline: number;
    readonly backOff: boolean;
    readonly failures: Array<string>;
  }

  const timeLeft = (pass: Pass) =>
    Effect.map(Clock.currentTimeMillis, (now) => Duration.millis(Math.max(0, pass.deadline - now)));

  const purge = (pass: Pass) =>
    Effect.gen(function* () {
      const deleted = yield* leftovers;
      const now = yield* Clock.currentTimeMillis;
      for (const threadId of waiting.keys())
        if (!deleted.includes(threadId)) waiting.delete(threadId);
      const due = pass.backOff
        ? deleted.filter((threadId) => (waiting.get(threadId)?.retryAt ?? 0) <= now)
        : deleted;
      const kept = yield* held(due);
      for (const threadId of kept) waitLonger(threadId, now);
      const purgeable = due.filter((threadId) => !kept.has(threadId));
      const threads = purgeable.slice(0, pass.limits.threads);
      let purgedThreads = 0;
      let purgedRows = 0;
      let cut = false;
      for (const threadId of threads) {
        const left = yield* timeLeft(pass);
        if (Duration.isZero(left)) {
          cut = true;
          break;
        }
        const exit = yield* maintenance
          .purgeDeletedThread(ThreadId.make(threadId))
          .pipe(Effect.timeoutOption(left), Effect.exit);
        if (exit._tag === "Failure") {
          if (Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(exit.cause);
          pass.failures.push(`thread ${threadId}: ${messageOf(exit.cause)}`);
          waitLonger(threadId, yield* Clock.currentTimeMillis);
          continue;
        }
        if (Option.isNone(exit.value)) {
          cut = true;
          break;
        }
        waiting.delete(threadId);
        purgedRows += exit.value.value;
        if (exit.value.value > 0) purgedThreads += 1;
      }
      return {
        purgedThreads,
        purgedRows,
        finished: !cut && threads.length === purgeable.length,
      };
    });

  const removeOrphans = (pass: Pass) =>
    Effect.gen(function* () {
      const directory = yield* attachmentsFolder;
      if (directory === null) return { removedFiles: 0, removedBytes: 0, finished: true };
      const reachable = yield* reachableSegments;
      const now = yield* Clock.currentTimeMillis;
      const entries = (yield* entriesOf(directory))
        .filter((entry) => entry > fileCursor)
        .toSorted()
        .slice(0, pass.limits.files);
      let finished = entries.length < pass.limits.files;
      const found: Array<StoredFile> = [];
      for (let start = 0; start < entries.length; start += FILE_BATCH) {
        if (Duration.isZero(yield* timeLeft(pass))) {
          finished = false;
          break;
        }
        const batch = entries.slice(start, start + FILE_BATCH);
        const files = yield* storedFiles(directory, batch, reachable, now);
        found.push(...files.filter((file) => file.orphanOf !== null));
        fileCursor = batch.at(-1) ?? fileCursor;
      }
      if (finished) fileCursor = "";
      if (found.length === 0) return { removedFiles: 0, removedBytes: 0, finished };
      const stillReachable = yield* reachableSegments;
      const removed = found.filter((file) => !stillReachable.has(file.orphanOf ?? ""));
      yield* Effect.forEach(
        removed,
        (file) => Effect.promise(() => NodeFS.rm(file.path, { force: true })),
        { concurrency: FILE_BATCH },
      );
      return {
        removedFiles: removed.length,
        removedBytes: removed.reduce((sum, file) => sum + file.bytes, 0),
        finished,
      };
    });

  /**
   * Copies the write-ahead log back and empties its file, which otherwise keeps the size of the
   * largest burst up to the journal size limit. It never waits: with a reader still in the log,
   * SQLite checkpoints what it can and leaves the file.
   */
  const truncateLog = Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* sql.reserve;
      yield* writer.execute("PRAGMA busy_timeout = 0", [], undefined);
      yield* writer
        .execute("PRAGMA wal_checkpoint(TRUNCATE)", [], undefined)
        .pipe(
          Effect.ensuring(
            Effect.ignore(
              writer.execute(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`, [], undefined),
            ),
          ),
        );
    }),
  ).pipe(Effect.uninterruptible);

  /** Holds `BACKLOG_CACHE_KIB` for the writer until the scope closes, unless it already has more. */
  const growWriterCache = (pageSize: number) =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* sql.reserve;
          const [row] = yield* writer.execute("PRAGMA cache_size", [], undefined);
          const previous = Number(row?.cache_size);
          if (!Number.isSafeInteger(previous)) return;
          const bytes = previous < 0 ? -previous * 1024 : previous * pageSize;
          if (bytes >= BACKLOG_CACHE_KIB * 1024) return;
          yield* Scope.addFinalizer(
            scope,
            sql
              .unsafe(`PRAGMA cache_size = ${previous}`)
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not restore the threads database's cache size", cause),
                ),
              ),
          );
          yield* writer.execute(`PRAGMA cache_size = -${BACKLOG_CACHE_KIB}`, [], undefined);
        }),
      );
    });

  const reclaimBatch = (batch: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* sql.reserve;
        const started = yield* Clock.monotonicTimeNanos;
        const rows = yield* writer
          .execute(`PRAGMA incremental_vacuum(${batch})`, [], undefined)
          .pipe(Effect.uninterruptible);
        const heldMs = Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000;
        return { freed: rows.length, heldMs };
      }),
    );

  const oneReclaimAtATime = yield* Semaphore.make(1);
  const walPath = `${folders.databasePath}-wal`;

  /**
   * Gives free pages back, `pages` of them at most and until `deadline`. Without a deadline it
   * goes on until none are left, a reader keeps the write-ahead log growing or it is interrupted,
   * in small batches: draining faster leaves one checkpoint so much that other writes wait for it.
   */
  const reclaim = (options: { readonly pages: number; readonly deadline?: number }) =>
    Effect.gen(function* () {
      if ((yield* pragma("auto_vacuum")) !== 2) return { reclaimedBytes: 0, finished: true };
      const pageSize = yield* pragma("page_size");
      const free = yield* pragma("freelist_count");
      if (free * pageSize >= DATABASE_COMPACTION_RECOMMENDED_BYTES)
        yield* growWriterCache(pageSize);
      const limit = Math.min(free, options.pages);
      const logLimit = yield* pragma("journal_size_limit");
      let batchPages = RECLAIM_MIN_BATCH_PAGES;
      let reclaimed = 0;
      let emptied = limit === free;
      while (reclaimed < limit) {
        if (options.deadline !== undefined) {
          if ((yield* Clock.currentTimeMillis) >= options.deadline) {
            emptied = false;
            break;
          }
        }
        const batch = Math.min(batchPages, limit - reclaimed);
        const { freed, heldMs } = yield* reclaimBatch(batch);
        reclaimed += freed;
        if (freed < batch) {
          emptied = true;
          break;
        }
        if (reclaimed >= limit) break;
        if (options.deadline === undefined && (yield* sizeOf(walPath)) > logLimit) {
          emptied = false;
          break;
        }
        if (options.deadline !== undefined && heldMs < RECLAIM_BATCH_TARGET_MS / 2) {
          batchPages = Math.min(RECLAIM_MAX_BATCH_PAGES, batchPages * 2);
        } else if (heldMs > RECLAIM_BATCH_TARGET_MS) {
          batchPages = Math.max(RECLAIM_MIN_BATCH_PAGES, Math.floor(batchPages / 2));
        }
        yield* Effect.sleep(
          Duration.millis(Math.max(RECLAIM_MIN_REST_MS, heldMs * RECLAIM_REST_FACTOR)),
        );
      }
      if ((yield* sizeOf(walPath)) > 0) {
        yield* truncateLog.pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Could not empty the threads database's write-ahead log", cause),
          ),
        );
      }
      return { reclaimedBytes: reclaimed * pageSize, finished: emptied };
    }).pipe(
      Effect.scoped,
      oneReclaimAtATime.withPermitsIfAvailable(1),
      Effect.map(Option.getOrElse(() => ({ reclaimedBytes: 0, finished: false }))),
    );

  /** Runs one step of a pass; a failure is noted and leaves the other steps to run. */
  const step = <A extends { readonly finished: boolean }, E>(
    pass: Pass,
    name: string,
    effect: Effect.Effect<A, E>,
    nothing: A,
  ) =>
    effect.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        pass.failures.push(`${name}: ${messageOf(cause)}`);
        return Effect.succeed(nothing);
      }),
    );

  /**
   * One pass, within `limits`; run again to take up what it left. An automatic pass (`backOff`)
   * leaves a thread whose purge failed or that something still reads for a while; a person's
   * tries every deleted thread.
   */
  const clean = (
    options: {
      readonly limits?: Limits;
      readonly backOff?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const limits = options.limits ?? PASS_LIMITS;
      const started = yield* Clock.currentTimeMillis;
      const pass: Pass = {
        limits,
        deadline: started + Duration.toMillis(limits.time),
        backOff: options.backOff ?? true,
        failures: [],
      };
      const purged = yield* step(pass, "deleted threads", purge(pass), {
        purgedThreads: 0,
        purgedRows: 0,
        finished: false,
      });
      const removed = yield* step(pass, "attachment files", removeOrphans(pass), {
        removedFiles: 0,
        removedBytes: 0,
        finished: false,
      });
      const reclaimed = yield* step(
        pass,
        "free pages",
        reclaim({ pages: limits.pages, deadline: pass.deadline }),
        { reclaimedBytes: 0, finished: false },
      );
      if (pass.failures.length > 0) {
        yield* Effect.logWarning(`Storage cleanup could not finish: ${pass.failures.join("; ")}`);
      }
      return {
        purgedThreads: purged.purgedThreads,
        purgedRows: purged.purgedRows,
        removedFiles: removed.removedFiles,
        removedBytes: removed.removedBytes,
        reclaimedBytes: reclaimed.reclaimedBytes,
        milliseconds: (yield* Clock.currentTimeMillis) - started,
        finished:
          pass.failures.length === 0 && purged.finished && removed.finished && reclaimed.finished,
        failures: pass.failures,
      } satisfies Cleaned;
    });

  /**
   * Deletes stored events over a day old, except the few later reads still need. It has no time
   * limit: a large history takes longer than any pass, and starting over would never reach its end.
   */
  const pruneEvents = Effect.gen(function* () {
    const pruned = yield* maintenance.pruneEventStore(yield* dutyCycle);
    return { prunedEvents: pruned.deletedEventCount, purgedRows: pruned.purgedRowCount };
  });

  /** Deletes old tool calls and their output, once the database holds enough for it to matter. */
  const pruneSteps = Effect.gen(function* () {
    const used = (yield* pragma("page_count")) - (yield* pragma("freelist_count"));
    if (used * (yield* pragma("page_size")) < STEPS_KEPT_BELOW_BYTES) return NO_STEPS_PRUNED;
    const pruned = yield* maintenance.pruneSteps({ betweenPages: yield* dutyCycle });
    return { deletedSteps: pruned.deletedStepCount, trimmedSteps: pruned.expiredOutputCount };
  });

  /** Gives back everything free once it is a backlog; less than that is left to `clean`. */
  const reclaimBacklog = Effect.gen(function* () {
    const free = (yield* pragma("freelist_count")) * (yield* pragma("page_size"));
    if (free < DATABASE_COMPACTION_RECOMMENDED_BYTES) return 0;
    return (yield* reclaim({ pages: Number.POSITIVE_INFINITY })).reclaimedBytes;
  });

  return { report, clean, pruneEvents, pruneSteps, reclaimBacklog };
});

export type StorageMaintenance = Effect.Success<ReturnType<typeof make>>;
