// What threads' storage holds and the cleanup that removes what nothing can reach. The purge of a
// deleted thread's content and the event history prune are upstream's
// apps/server/src/orchestration-v2/ProjectionMaintenance.ts; giving free pages back follows the
// reclaim in upstream's apps/server/src/persistence/DatabaseStorage.ts at commit fc9d1b57c, in
// batches of four pages a couple of milliseconds apart.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ThreadId } from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";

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
const RECLAIM_BATCH_PAGES = 4;
const RECLAIM_REST = Duration.millis(2);
/** What `nodeSqliteClient` gives every connection of the store. */
const BUSY_TIMEOUT_MS = 5000;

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
    readonly deletedThreadsWithContent: number;
    readonly orphanedFiles: number;
    readonly orphanedBytes: number;
    readonly reclaimableBytes: number;
  };
}

export interface Cleaned {
  readonly purgedThreads: number;
  readonly purgedRows: number;
  readonly prunedEvents: number;
  readonly removedFiles: number;
  readonly removedBytes: number;
  readonly reclaimedBytes: number;
  readonly milliseconds: number;
  /** False when a limit stopped the pass before everything it found was done. */
  readonly finished: boolean;
}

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

const realInside = (root: string, target: string) => {
  try {
    const realRoot = NodeFS.realpathSync(root);
    const real = NodeFS.realpathSync(target);
    return real === realRoot || real.startsWith(`${realRoot}${NodePath.sep}`) ? real : null;
  } catch {
    return null;
  }
};

const sizeOf = (target: string): number => {
  const stat = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return 0;
  if (!stat.isDirectory()) return stat.size;
  return NodeFS.readdirSync(target).reduce(
    (sum, entry) => sum + sizeOf(NodePath.join(target, entry)),
    0,
  );
};

const subfolders = (folder: string) =>
  NodeFS.existsSync(folder)
    ? NodeFS.readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];

/** The attachment id a stored file belongs to, as upstream's attachment store names files. */
const attachmentIdOf = (entry: string) => {
  const stored =
    entry.endsWith(".txt") && entry.slice(0, -4).includes(".") ? entry.slice(0, -4) : entry;
  const dot = stored.lastIndexOf(".");
  return dot <= 0 ? null : stored.slice(0, dot);
};

/**
 * An attachment file whose thread is gone or purged, old enough that no thread being made or
 * arriving can claim it: a regular file directly in the attachments folder, never a link.
 */
const orphan = (
  directory: string,
  entry: string,
  reachable: ReadonlySet<string>,
  now: number,
): { readonly path: string; readonly bytes: number; readonly segment: string } | null => {
  const id = attachmentIdOf(entry);
  const segment = id === null ? null : parseThreadSegmentFromAttachmentId(id);
  if (segment === null || segment === PENDING_ATTACHMENT_THREAD_SEGMENT) return null;
  if (reachable.has(segment)) return null;
  const path = NodePath.join(directory, entry);
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) return null;
  if (now - stat.mtimeMs < Duration.toMillis(ORPHAN_AGE)) return null;
  return { path, bytes: stat.size, segment };
};

export const make = Effect.fn("StorageMaintenance.make")(function* (folders: Folders) {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  let threadCursor = "";
  let fileCursor = "";

  const pragma = (name: string) =>
    sql
      .unsafe<Record<string, number>>(`PRAGMA ${name}`)
      .pipe(Effect.map((rows) => Number(Object.values(rows[0] ?? {})[0] ?? 0)));

  const deletedWithContent = (after: string, limit: number) =>
    sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NOT NULL
        AND title <> ${ProjectionMaintenance.DELETED_THREAD_TITLE}
        AND thread_id > ${after}
      ORDER BY thread_id
      LIMIT ${limit}
    `.pipe(NodeSqliteClient.readOnly);

  /** The attachment segments of every thread that may still show its files. */
  const reachableSegments = sql<{ readonly thread_id: string; readonly gone: number }>`
    SELECT thread.thread_id,
      thread.deleted_at IS NOT NULL
        AND thread.title = ${ProjectionMaintenance.DELETED_THREAD_TITLE}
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

  const attachmentsFolder = () => realInside(folders.root, folders.attachmentsDir);

  const report = Effect.gen(function* () {
    const pageSize = yield* pragma("page_size");
    const pages = yield* pragma("page_count");
    const free = yield* pragma("freelist_count");
    const tables = yield* sql<{ readonly name: string; readonly table_name: string | null }>`
      SELECT name, tbl_name AS table_name FROM sqlite_schema WHERE type IN ('table', 'index')
    `.pipe(NodeSqliteClient.readOnly);
    const tableOf = new Map(tables.map((row) => [row.name, row.table_name ?? row.name]));
    const used = yield* sql<{ readonly name: string; readonly bytes: number }>`
      SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name
    `.pipe(NodeSqliteClient.readOnly);
    const categories = { conversation: 0, eventHistory: 0, searchIndex: 0, bookkeeping: 0 };
    for (const row of used) categories[categoryOf(tableOf.get(row.name) ?? row.name)] += row.bytes;

    const now = yield* Clock.currentTimeMillis;
    const directory = attachmentsFolder();
    const reachable = yield* reachableSegments;
    const attachments = { files: 0, bytes: 0 };
    const orphaned = { files: 0, bytes: 0 };
    if (directory !== null) {
      for (const entry of NodeFS.readdirSync(directory)) {
        const stat = NodeFS.lstatSync(NodePath.join(directory, entry), { throwIfNoEntry: false });
        if (stat === undefined || !stat.isFile()) continue;
        attachments.files += 1;
        attachments.bytes += stat.size;
        const found = orphan(directory, entry, reachable, now);
        if (found === null) continue;
        orphaned.files += 1;
        orphaned.bytes += found.bytes;
      }
    }
    const waiting = yield* deletedWithContent("", Number.MAX_SAFE_INTEGER);
    const worktrees = NodePath.join(folders.root, "worktrees");
    return {
      database: {
        bytes: pages * pageSize,
        walBytes: sizeOf(`${folders.databasePath}-wal`),
        conversationBytes: categories.conversation,
        eventHistoryBytes: categories.eventHistory,
        searchIndexBytes: categories.searchIndex,
        bookkeepingBytes: categories.bookkeeping,
        freeBytes: free * pageSize,
      },
      attachments,
      handoffBytes: sizeOf(NodePath.join(folders.root, "handoff")),
      worktrees: subfolders(worktrees).reduce(
        (sum, repository) => sum + subfolders(NodePath.join(worktrees, repository)).length,
        0,
      ),
      cleanup: {
        deletedThreadsWithContent: waiting.length,
        orphanedFiles: orphaned.files,
        orphanedBytes: orphaned.bytes,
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

  const purge = (limits: Limits, before: () => Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      const threads = yield* deletedWithContent(threadCursor, limits.threads);
      let purgedThreads = 0;
      let purgedRows = 0;
      for (const { thread_id: threadId } of threads) {
        if (!(yield* before())) return { purgedThreads, purgedRows, finished: false };
        const rows = yield* maintenance.purgeDeletedThread(ThreadId.make(threadId));
        threadCursor = threadId;
        purgedRows += rows;
        if (rows > 0) purgedThreads += 1;
      }
      const finished = threads.length < limits.threads;
      if (finished) threadCursor = "";
      return { purgedThreads, purgedRows, finished };
    });

  const removeOrphans = (limits: Limits, before: () => Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      const directory = attachmentsFolder();
      if (directory === null) return { removedFiles: 0, removedBytes: 0, finished: true };
      const reachable = yield* reachableSegments;
      const now = yield* Clock.currentTimeMillis;
      const entries = NodeFS.readdirSync(directory)
        .filter((entry) => entry > fileCursor)
        .toSorted()
        .slice(0, limits.files);
      let finished = entries.length < limits.files;
      const found = [];
      for (const entry of entries) {
        if (!(yield* before())) {
          finished = false;
          break;
        }
        fileCursor = entry;
        const file = orphan(directory, entry, reachable, now);
        if (file !== null) found.push(file);
      }
      if (finished) fileCursor = "";
      if (found.length === 0) return { removedFiles: 0, removedBytes: 0, finished };
      const stillReachable = yield* reachableSegments;
      const removed = found.filter((file) => !stillReachable.has(file.segment));
      for (const file of removed) NodeFS.rmSync(file.path, { force: true });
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

  const reclaim = (limits: Limits, before: () => Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      if ((yield* pragma("auto_vacuum")) !== 2) return { reclaimedBytes: 0, finished: true };
      const pageSize = yield* pragma("page_size");
      const free = yield* pragma("freelist_count");
      const limit = Math.min(free, limits.pages);
      let reclaimed = 0;
      let emptied = limit === free;
      while (reclaimed < limit) {
        if (!(yield* before())) {
          emptied = false;
          break;
        }
        if (reclaimed > 0) yield* Effect.sleep(RECLAIM_REST);
        const batch = Math.min(RECLAIM_BATCH_PAGES, limit - reclaimed);
        const rows = yield* Effect.scoped(
          Effect.flatMap(sql.reserve, (writer) =>
            writer.execute(`PRAGMA incremental_vacuum(${batch})`, [], undefined),
          ).pipe(Effect.uninterruptible),
        );
        reclaimed += rows.length;
        if (rows.length < batch) {
          emptied = true;
          break;
        }
      }
      if (sizeOf(`${folders.databasePath}-wal`) > 0) {
        yield* truncateLog.pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Could not empty the threads database's write-ahead log", cause),
          ),
        );
      }
      return { reclaimedBytes: reclaimed * pageSize, finished: emptied };
    });

  /** One pass, within `limits`; run again to take up what it left. */
  const clean = (options: { readonly limits?: Limits; readonly pruneEventHistory: boolean }) =>
    Effect.gen(function* () {
      const limits = options.limits ?? PASS_LIMITS;
      const started = yield* Clock.currentTimeMillis;
      const deadline = started + Duration.toMillis(limits.time);
      const before = () => Effect.map(Clock.currentTimeMillis, (now) => now < deadline);
      let prunedEvents = 0;
      let purged = { purgedThreads: 0, purgedRows: 0, finished: true };
      if (options.pruneEventHistory) {
        const pruned = yield* maintenance.pruneEventStore(yield* dutyCycle);
        prunedEvents = pruned.deletedEventCount;
        purged = { purgedThreads: 0, purgedRows: pruned.purgedRowCount, finished: true };
      } else {
        purged = yield* purge(limits, before);
      }
      const removed = yield* removeOrphans(limits, before);
      const reclaimed = yield* reclaim(limits, before);
      return {
        purgedThreads: purged.purgedThreads,
        purgedRows: purged.purgedRows,
        prunedEvents,
        removedFiles: removed.removedFiles,
        removedBytes: removed.removedBytes,
        reclaimedBytes: reclaimed.reclaimedBytes,
        milliseconds: (yield* Clock.currentTimeMillis) - started,
        finished: purged.finished && removed.finished && reclaimed.finished,
      } satisfies Cleaned;
    });

  return { report, clean };
});

export type StorageMaintenance = Effect.Success<ReturnType<typeof make>>;
