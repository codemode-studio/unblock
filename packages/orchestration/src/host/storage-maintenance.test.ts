import * as NodeHash from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as StorageMaintenance from "./storage-maintenance.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));
const instanceId = ProviderInstanceId.make("scripted");
const NO_LIMIT: StorageMaintenance.Limits = {
  threads: 1000,
  files: 1000,
  pages: 1_000_000,
  time: Duration.hours(1),
};

const folderFor = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const root = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `storage-${name}-`));
  const attachmentsDir = NodePath.join(root, "userdata", "attachments");
  NodeFS.mkdirSync(attachmentsDir, { recursive: true });
  return { root, attachmentsDir, databasePath: NodePath.join(root, "userdata", "statev2.sqlite") };
};

const storeAt = (databasePath: string) => {
  const database = SqlitePersistence.layerFromPath(databasePath).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ).pipe(Layer.provideMerge(database));
  return Layer.mergeAll(
    EventSink.layer.pipe(Layer.provide(stores)),
    ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
  ).pipe(Layer.provideMerge(stores));
};

const makeThread = (id: string, now: DateTime.Utc, settled = false): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make("project:storage"),
    title: `Title of ${id}`,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "scripted-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: settled ? "settled" : null,
    settledAt: settled ? now : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

/** A thread with a message and a big tool output, written through the real projections. */
const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:${thread.id}:created`),
          type: "thread.created",
          threadId: thread.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make(`event:${thread.id}:message`),
          type: "message.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: MessageId.make(`message:${thread.id}`),
            threadId: thread.id,
            runId: null,
            nodeId: null,
            role: "user",
            text: `What ${thread.id} asked`,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        ...Array.from({ length: 30 }, (_, index): OrchestrationV2DomainEvent => ({
          id: EventId.make(`event:${thread.id}:item:${index}`),
          type: "turn-item.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:${thread.id}:${index}`),
            threadId: thread.id,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index,
            status: "completed",
            title: "ls",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "ls -la",
            output: `${thread.id} `.repeat(2_000),
          },
        })),
      ],
    }),
  );

/** Deleted with nothing purging it, as a delete leaves a thread when its purge found work still reading it. */
const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

/** Every row that names the thread, across the database, as JSON. */
const everythingOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT m.name FROM sqlite_schema AS m JOIN pragma_table_info(m.name) AS c
      WHERE m.type = 'table' AND c.name = 'thread_id' ORDER BY m.name
    `;
    const rows: Record<string, unknown> = {};
    for (const { name } of tables) {
      rows[name] = yield* sql`SELECT * FROM ${sql(name)} WHERE thread_id = ${threadId}`;
    }
    rows.events =
      yield* sql`SELECT * FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence`;
    return rows;
  });

const contentRows = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(
      ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES,
      (table) =>
        sql<{
          readonly count: number;
        }>`SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}`,
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, [row]) => sum + (row?.count ?? 0), 0)));

const pages = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.all({
    count: sql<{ readonly page_count: number }>`PRAGMA page_count`,
    free: sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  }),
).pipe(
  Effect.map(({ count, free }) => ({
    count: count[0]?.page_count ?? 0,
    free: free[0]?.freelist_count ?? 0,
  })),
);

/** The name upstream's attachment store gives a thread's text file, the same for the same thread. */
const attachmentOf = (threadId: string) =>
  `${toSafeThreadAttachmentSegment(threadId)}-${uuidOf(threadId)}-txt.txt`;

const uuidOf = (seed: string) => {
  const hex = NodeHash.createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

const writeFile = (folder: string, name: string, age: Duration.Duration, now: number) => {
  const path = NodePath.join(folder, name);
  NodeFS.writeFileSync(path, `bytes of ${name}`);
  const at = new Date(now - Duration.toMillis(age));
  NodeFS.utimesSync(path, at, at);
  return path;
};

it.live(
  "a pass purges what a deleted thread left and keeps every row of a live and a settled thread",
  () => {
    const folders = folderFor("purge");
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      const live = makeThread("thread:live", now);
      const settled = makeThread("thread:settled", now, true);
      const deleted = makeThread("thread:deleted", now);
      yield* writeThread(live, now);
      yield* writeThread(settled, now);
      yield* writeThread(deleted, now);
      yield* deleteThread(deleted, now);
      const liveBefore = yield* everythingOf(live.id);
      const settledBefore = yield* everythingOf(settled.id);
      const storage = yield* StorageMaintenance.make(folders);

      assert.equal((yield* storage.report).cleanup.deletedThreadsWithContent, 1);
      const before = yield* pages;
      const cleaned = yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false });

      assert.equal(cleaned.purgedThreads, 1);
      assert.equal(yield* contentRows(deleted.id), 0);
      assert.deepEqual(yield* everythingOf(live.id), liveBefore);
      assert.deepEqual(yield* everythingOf(settled.id), settledBefore);
      const after = yield* pages;
      assert.isAbove(cleaned.reclaimedBytes, 0);
      assert.equal(after.free, 0);
      assert.isBelow(after.count, before.count);
      assert.isTrue(cleaned.finished);
      assert.equal((yield* storage.report).cleanup.deletedThreadsWithContent, 0);
    }).pipe(Effect.provide(storeAt(folders.databasePath)));
  },
);

it.live(
  "only an old attachment file of a gone or purged thread is removed, never a link or one outside",
  () => {
    const folders = folderFor("files");
    const outside = folderFor("outside");
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const live = makeThread("thread:files-live", now);
      const settled = makeThread("thread:files-settled", now, true);
      const kept = makeThread("thread:files-kept", now);
      const fork: OrchestrationV2AppThread = {
        ...makeThread("thread:files-fork", now),
        forkedFrom: { type: "run", threadId: kept.id, runId: RunId.make("run:files-kept") },
      };
      yield* writeThread(live, now);
      yield* writeThread(settled, now);
      yield* writeThread(kept, now);
      yield* writeThread(fork, now);
      yield* deleteThread(kept, now);
      const old = Duration.days(2);
      const dir = folders.attachmentsDir;
      const liveFile = writeFile(dir, attachmentOf(live.id), old, nowMs);
      const settledFile = writeFile(dir, attachmentOf(settled.id), old, nowMs);
      const keptFile = writeFile(dir, attachmentOf(kept.id), old, nowMs);
      const pending = writeFile(
        dir,
        `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuidOf("upload")}-txt.txt`,
        old,
        nowMs,
      );
      const young = writeFile(dir, attachmentOf("thread:arriving"), Duration.hours(1), nowMs);
      const gone = writeFile(dir, attachmentOf("thread:gone"), old, nowMs);
      const sidecar = writeFile(dir, `${attachmentOf("thread:gone")}.txt`, old, nowMs);
      const target = writeFile(outside.attachmentsDir, "precious.txt", old, nowMs);
      const link = NodePath.join(dir, attachmentOf("thread:linked"));
      NodeFS.symlinkSync(target, link);
      const storage = yield* StorageMaintenance.make(folders);

      const report = yield* storage.report;
      assert.equal(report.cleanup.orphanedFiles, 2);
      const cleaned = yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false });

      assert.equal(cleaned.removedFiles, 2);
      for (const path of [liveFile, settledFile, keptFile, pending, young, link, target]) {
        assert.isTrue(NodeFS.existsSync(path), path);
      }
      assert.isFalse(NodeFS.existsSync(gone));
      assert.isFalse(NodeFS.existsSync(sidecar));

      const escaping = { ...folders, attachmentsDir: outside.attachmentsDir };
      writeFile(outside.attachmentsDir, attachmentOf("thread:gone"), old, nowMs);
      const elsewhere = yield* StorageMaintenance.make(escaping);
      assert.equal(
        (yield* elsewhere.clean({ limits: NO_LIMIT, pruneEventHistory: false })).removedFiles,
        0,
      );
      NodeFS.rmSync(dir, { recursive: true });
      NodeFS.symlinkSync(outside.attachmentsDir, dir);
      assert.equal(
        (yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false })).removedFiles,
        0,
      );
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(outside.attachmentsDir, attachmentOf("thread:gone"))),
      );
    }).pipe(Effect.provide(storeAt(folders.databasePath)));
  },
);

it.live("a pass stops at its limits and the next takes up the rest", () => {
  const folders = folderFor("limits");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    for (const name of ["a", "b", "c"]) {
      const thread = makeThread(`thread:limits-${name}`, now);
      yield* writeThread(thread, now);
      yield* deleteThread(thread, now);
      writeFile(
        folders.attachmentsDir,
        attachmentOf(`thread:gone-${name}`),
        Duration.days(2),
        nowMs,
      );
    }
    const storage = yield* StorageMaintenance.make(folders);
    const limits = { threads: 2, files: 2, pages: 3, time: Duration.hours(1) };

    const first = yield* storage.clean({ limits, pruneEventHistory: false });
    assert.deepEqual([first.purgedThreads, first.removedFiles, first.finished], [2, 2, false]);
    assert.equal(first.reclaimedBytes, 3 * 4096);

    const second = yield* storage.clean({ limits, pruneEventHistory: false });
    assert.deepEqual([second.purgedThreads, second.removedFiles], [1, 1]);
    let pass = second;
    while (!pass.finished) pass = yield* storage.clean({ limits, pruneEventHistory: false });
    assert.equal((yield* pages).free, 0);
    const report = yield* storage.report;
    assert.deepEqual(
      [report.cleanup.deletedThreadsWithContent, report.cleanup.orphanedFiles],
      [0, 0],
    );
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.live("a pass that runs out of time leaves the rest for the next", () => {
  const folders = folderFor("time");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread("thread:time", now);
    yield* writeThread(thread, now);
    yield* deleteThread(thread, now);
    const storage = yield* StorageMaintenance.make(folders);

    const none = yield* storage.clean({
      limits: { ...NO_LIMIT, time: Duration.zero },
      pruneEventHistory: false,
    });
    assert.deepEqual([none.purgedThreads, none.reclaimedBytes, none.finished], [0, 0, false]);
    assert.equal(
      (yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false })).purgedThreads,
      1,
    );
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.live("a pass cut in the middle of a purge is taken up again by the next", () => {
  const folders = folderFor("cut");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const live = makeThread("thread:cut-live", now);
    const deleted = makeThread("thread:cut", now);
    yield* writeThread(live, now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);
    const liveBefore = yield* everythingOf(live.id);
    const storage = yield* StorageMaintenance.make(folders);

    let statements = 0;
    const cutAfterTwoDeletes: Statement.Transformer = (statement) =>
      statement.compile()[0].trimStart().startsWith("DELETE FROM") && ++statements > 2
        ? Effect.die("the kernel stopped")
        : Effect.succeed(statement);
    const cut = yield* storage
      .clean({ limits: NO_LIMIT, pruneEventHistory: false })
      .pipe(Effect.provideService(Statement.CurrentTransformer, cutAfterTwoDeletes), Effect.exit);
    assert.isTrue(cut._tag === "Failure");
    assert.isAbove(yield* contentRows(deleted.id), 0);

    const resumed = yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false });
    assert.equal(resumed.purgedThreads, 1);
    assert.equal(yield* contentRows(deleted.id), 0);
    assert.deepEqual(yield* everythingOf(live.id), liveBefore);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.effect("with event history pruning on, events a day old go and every conversation stays", () => {
  const folders = folderFor("events");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const live = makeThread("thread:events-live", now);
    const settled = makeThread("thread:events-settled", now, true);
    yield* writeThread(live, now);
    yield* writeThread(settled, now);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const conversations = Effect.all([
      projections.getThreadProjection(live.id),
      projections.getThreadProjection(settled.id),
    ]);
    const before = yield* conversations;
    const events = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM orchestration_events`,
    ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));
    const storage = yield* StorageMaintenance.make(folders);
    const limits = { ...NO_LIMIT, pages: 4 };

    const kept = yield* events;
    yield* storage.clean({ limits, pruneEventHistory: false });
    yield* TestClock.adjust("2 days");
    yield* storage.clean({ limits, pruneEventHistory: false });
    assert.equal(yield* events, kept);

    yield* storage.clean({ limits, pruneEventHistory: true });
    yield* TestClock.adjust("1 day");
    const pruned = yield* storage.clean({ limits, pruneEventHistory: true });
    assert.isAbove(pruned.prunedEvents, 0);
    assert.equal(yield* events, kept - pruned.prunedEvents);
    assert.deepEqual(yield* conversations, before);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});
