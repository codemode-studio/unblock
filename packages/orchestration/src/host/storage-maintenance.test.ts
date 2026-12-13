import * as NodeHash from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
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
/** One batch of pages, which a pass gives back without resting, so it runs under `TestClock`. */
const ONE_BATCH = { ...NO_LIMIT, pages: 4 };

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

      assert.equal((yield* storage.report).cleanup.threadsToPurge, 1);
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
      assert.equal((yield* storage.report).cleanup.threadsToPurge, 0);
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
    assert.deepEqual([report.cleanup.threadsToPurge, report.cleanup.orphanedFiles], [0, 0]);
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

it.live(
  "a pass stopped in the middle of a purge logs no failure and the next takes the thread up again",
  () => {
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

      const stopping = yield* Deferred.make<void>();
      let statements = 0;
      const stopAfterTwoDeletes: Statement.Transformer = (statement) =>
        statement.compile()[0].trimStart().startsWith("DELETE FROM") && ++statements > 2
          ? Effect.andThen(Deferred.succeed(stopping, undefined), Effect.never)
          : Effect.succeed(statement);
      const logged: Array<unknown> = [];
      const running = yield* storage
        .clean({ limits: NO_LIMIT, pruneEventHistory: false })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, stopAfterTwoDeletes),
          Effect.provide(Logger.layer([Logger.make(({ message }) => logged.push(message))])),
          Effect.forkChild,
        );
      yield* Deferred.await(stopping);
      yield* Fiber.interrupt(running);
      const stopped = yield* Effect.exit(Fiber.join(running));
      assert.isTrue(stopped._tag === "Failure" && Cause.hasInterruptsOnly(stopped.cause));
      assert.deepEqual(logged, []);
      assert.isAbove(yield* contentRows(deleted.id), 0);

      const resumed = yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false });
      assert.equal(resumed.purgedThreads, 1);
      assert.equal(yield* contentRows(deleted.id), 0);
      assert.deepEqual(yield* everythingOf(live.id), liveBefore);
    }).pipe(Effect.provide(storeAt(folders.databasePath)));
  },
);

const writeEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events }));

it.live("a deleted task whose parent is alive keeps its content until the parent goes", () => {
  const folders = folderFor("task");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const parent = makeThread("thread:task-parent", now);
    const child = makeThread("thread:task-child", now);
    yield* writeThread(parent, now);
    yield* writeThread(child, now);
    yield* writeEvents([
      {
        id: EventId.make("event:task"),
        type: "subagent.updated",
        threadId: parent.id,
        occurredAt: now,
        payload: {
          id: NodeId.make("node:task"),
          threadId: parent.id,
          runId: null,
          parentNodeId: NodeId.make("node:parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("scripted"),
          providerInstanceId: instanceId,
          providerThreadId: null,
          childThreadId: child.id,
          nativeTaskRef: null,
          prompt: "Look into it",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      },
    ]);
    yield* deleteThread(child, now);
    const storage = yield* StorageMaintenance.make(folders);

    const report = yield* storage.report;
    assert.deepEqual([report.cleanup.threadsToPurge, report.cleanup.threadsKept], [0, 1]);
    yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false, backOff: false });
    assert.isAbove(yield* contentRows(child.id), 0);

    yield* deleteThread(parent, now);
    const cleaned = yield* storage.clean({
      limits: NO_LIMIT,
      pruneEventHistory: false,
      backOff: false,
    });
    assert.equal(cleaned.purgedThreads, 2);
    assert.equal(yield* contentRows(child.id), 0);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.live("a deleted fork whose merge-back is pending keeps its content until it is taken", () => {
  const folders = folderFor("merge-back");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const parent = makeThread("thread:merge-parent", now);
    const fork = makeThread("thread:merge-fork", now);
    yield* writeThread(parent, now);
    yield* writeThread(fork, now);
    const transfer = (status: "pending" | "consumed") => ({
      id: ContextTransferId.make("transfer:merge-back"),
      type: "merge_back" as const,
      sourceThreadId: fork.id,
      targetThreadId: parent.id,
      sourcePoint: { threadId: fork.id },
      basePoint: null,
      sourceProviderInstanceId: instanceId,
      targetProviderInstanceId: instanceId,
      targetRunId: null,
      status,
      resolution: null,
      createdBy: "user" as const,
      error: null,
      createdAt: now,
      updatedAt: now,
      consumedAt: status === "consumed" ? now : null,
    });
    yield* writeEvents([
      {
        id: EventId.make("event:merge-back"),
        type: "context-transfer.created",
        threadId: parent.id,
        occurredAt: now,
        payload: transfer("pending"),
      },
    ]);
    yield* deleteThread(fork, now);
    const storage = yield* StorageMaintenance.make(folders);

    const report = yield* storage.report;
    assert.deepEqual([report.cleanup.threadsToPurge, report.cleanup.threadsKept], [0, 1]);
    yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false, backOff: false });
    assert.isAbove(yield* contentRows(fork.id), 0);

    yield* writeEvents([
      {
        id: EventId.make("event:merge-back-taken"),
        type: "context-transfer.updated",
        threadId: parent.id,
        occurredAt: now,
        payload: transfer("consumed"),
      },
    ]);
    const cleaned = yield* storage.clean({
      limits: NO_LIMIT,
      pruneEventHistory: false,
      backOff: false,
    });
    assert.equal(cleaned.purgedThreads, 1);
    assert.equal(yield* contentRows(fork.id), 0);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.live("a thread deleted while a pass runs is purged by the next pass", () => {
  const folders = folderFor("during");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const first = makeThread("thread:during-a", now);
    const later = makeThread("thread:during-b", now);
    yield* writeThread(first, now);
    yield* writeThread(later, now);
    yield* deleteThread(first, now);
    const storage = yield* StorageMaintenance.make(folders);
    const sink = yield* EventSink.EventSinkV2;
    let deleting: Effect.Effect<unknown> | undefined = Effect.orDie(
      sink.write({
        events: [
          {
            id: EventId.make(`event:${later.id}:deleted`),
            type: "thread.deleted",
            threadId: later.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...later, deletedAt: now, updatedAt: now },
          },
        ],
      }),
    );
    const deleteLaterOnFirstPurge: Statement.Transformer = (statement) => {
      const [text, params] = statement.compile();
      const write = deleting;
      if (write === undefined || !text.trimStart().startsWith("DELETE FROM")) {
        return Effect.succeed(statement);
      }
      if (!params.includes(first.id)) return Effect.succeed(statement);
      deleting = undefined;
      return Effect.as(write, statement);
    };

    const during = yield* storage
      .clean({ limits: NO_LIMIT, pruneEventHistory: false })
      .pipe(Effect.provideService(Statement.CurrentTransformer, deleteLaterOnFirstPurge));
    assert.deepEqual([during.purgedThreads, during.failures], [1, []]);
    assert.isAbove(yield* contentRows(later.id), 0);

    const next = yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false });
    assert.equal(next.purgedThreads, 1);
    assert.equal(yield* contentRows(later.id), 0);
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

/** Each DELETE takes `wait` of the clock before it runs. */
const slowDeletes =
  (wait: Duration.Duration): Statement.Transformer =>
  (statement) =>
    statement.compile()[0].trimStart().startsWith("DELETE FROM")
      ? Effect.as(Effect.sleep(wait), statement)
      : Effect.succeed(statement);

const failingPurgeOf =
  (threadId: string, attempts: { count: number }): Statement.Transformer =>
  (statement, sql) => {
    const [text, params] = statement.compile();
    if (!text.trimStart().startsWith("DELETE FROM") || !params.includes(threadId)) {
      return Effect.succeed(statement);
    }
    attempts.count += 1;
    return Effect.succeed(sql.unsafe("DELETE FROM a_table_the_disk_lost"));
  };

it.effect(
  "a deleted thread whose purge always fails holds back no other cleanup and is not retried each hour",
  () => {
    const folders = folderFor("failing");
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      const now = yield* DateTime.now;
      const broken = makeThread("thread:failing-a", now);
      const other = makeThread("thread:failing-b", now);
      for (const thread of [broken, other]) {
        yield* writeThread(thread, now);
        yield* deleteThread(thread, now);
      }
      const gone = writeFile(
        folders.attachmentsDir,
        attachmentOf("thread:gone"),
        Duration.days(2),
        DateTime.toEpochMillis(now),
      );
      const storage = yield* StorageMaintenance.make(folders);
      const attempts = { count: 0 };
      const pass = storage
        .clean({ limits: ONE_BATCH, pruneEventHistory: false })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, failingPurgeOf(broken.id, attempts)),
        );

      const first = yield* pass;
      assert.equal(first.purgedThreads, 1);
      assert.equal(yield* contentRows(other.id), 0);
      assert.isFalse(NodeFS.existsSync(gone));
      assert.isAbove(first.reclaimedBytes, 0);
      assert.isFalse(first.finished);
      assert.lengthOf(first.failures, 1);
      for (let hour = 1; hour <= 6; hour++) {
        yield* TestClock.adjust("1 hour");
        yield* pass;
      }
      assert.equal(attempts.count, 3);
      assert.isAbove(yield* contentRows(broken.id), 0);
    }).pipe(Effect.provide(storeAt(folders.databasePath)));
  },
);

it.effect("a thread renamed to the placeholder title and then deleted is still purged", () => {
  const folders = folderFor("renamed");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = {
      ...makeThread("thread:renamed", now),
      title: ProjectionMaintenance.DELETED_THREAD_TITLE,
    };
    yield* writeThread({ ...thread, title: "First title" }, now);
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({
        events: [
          {
            id: EventId.make(`event:${thread.id}:renamed`),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      }),
    );
    yield* deleteThread(thread, now);
    const storage = yield* StorageMaintenance.make(folders);

    const cleaned = yield* storage.clean({ limits: ONE_BATCH, pruneEventHistory: false });
    assert.equal(cleaned.purgedThreads, 1);
    assert.equal(yield* contentRows(thread.id), 0);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.live(
  "the report counts a deleted thread a live fork still shows as kept, not as one to remove",
  () => {
    const folders = folderFor("kept");
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      const source = makeThread("thread:kept-source", now);
      const fork: OrchestrationV2AppThread = {
        ...makeThread("thread:kept-fork", now),
        forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:kept-source") },
      };
      yield* writeThread(source, now);
      yield* writeThread(fork, now);
      yield* deleteThread(source, now);
      const storage = yield* StorageMaintenance.make(folders);

      const report = yield* storage.report;
      const cleaned = yield* storage.clean({ limits: NO_LIMIT, pruneEventHistory: false });
      assert.deepEqual([report.cleanup.threadsToPurge, report.cleanup.threadsKept], [0, 1]);
      assert.equal(cleaned.purgedThreads, 0);
      assert.isAbove(yield* contentRows(source.id), 0);
    }).pipe(Effect.provide(storeAt(folders.databasePath)));
  },
);

it.effect("a pass stops a long purge when its time is up and the next finishes it", () => {
  const folders = folderFor("long");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread("thread:long", now);
    yield* writeThread(thread, now);
    yield* deleteThread(thread, now);
    const storage = yield* StorageMaintenance.make(folders);
    const running = yield* storage
      .clean({ limits: { ...NO_LIMIT, time: Duration.seconds(30) }, pruneEventHistory: false })
      .pipe(
        Effect.provideService(Statement.CurrentTransformer, slowDeletes(Duration.seconds(5))),
        Effect.forkChild,
      );
    yield* TestClock.adjust("30 seconds");
    const cut = yield* Fiber.join(running);
    assert.isFalse(cut.finished);
    assert.isAbove(yield* contentRows(thread.id), 0);

    const rest = yield* storage.clean({ limits: ONE_BATCH, pruneEventHistory: false });
    assert.equal(rest.purgedThreads, 1);
    assert.equal(yield* contentRows(thread.id), 0);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.effect("with event history pruning on, a pass still ends when its time is up", () => {
  const folders = folderFor("prune-time");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    for (const name of ["a", "b"]) yield* writeThread(makeThread(`thread:prune-${name}`, now), now);
    const storage = yield* StorageMaintenance.make(folders);
    const limits = { ...ONE_BATCH, time: Duration.seconds(30) };
    yield* storage.clean({ limits, pruneEventHistory: true });
    yield* TestClock.adjust("2 days");
    const running = yield* storage
      .clean({ limits, pruneEventHistory: true })
      .pipe(
        Effect.provideService(Statement.CurrentTransformer, slowDeletes(Duration.seconds(20))),
        Effect.forkChild,
      );
    yield* TestClock.adjust("30 seconds");
    const cut = yield* Fiber.join(running);
    assert.isFalse(cut.finished);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});

it.effect("a deleted thread a live fork still shows is not checked again each hour", () => {
  const folders = folderFor("kept-hourly");
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const source = makeThread("thread:hourly-source", now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread("thread:hourly-fork", now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:hourly-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);
    yield* deleteThread(source, now);
    const storage = yield* StorageMaintenance.make(folders);
    let checked = 0;
    const countChecks: Statement.Transformer = (statement) => {
      if (statement.compile()[1].includes(source.id)) checked += 1;
      return Effect.succeed(statement);
    };
    const pass = storage
      .clean({ limits: ONE_BATCH, pruneEventHistory: false })
      .pipe(Effect.provideService(Statement.CurrentTransformer, countChecks));

    const passesThatChecked: Array<number> = [];
    for (let hour = 0; hour <= 6; hour++) {
      const before = checked;
      yield* pass;
      if (checked > before) passesThatChecked.push(hour);
      yield* TestClock.adjust("1 hour");
    }
    assert.deepEqual(passesThatChecked, [0, 2, 6]);
    assert.isAbove(yield* contentRows(source.id), 0);
  }).pipe(Effect.provide(storeAt(folders.databasePath)));
});
