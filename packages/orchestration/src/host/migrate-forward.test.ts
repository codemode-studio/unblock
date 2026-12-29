import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";

const EARLIER_SCHEMAS = [
  { upstream: "2623dbd0", version: 136 },
  { upstream: "b8dbec2c", version: 173 },
] as const;
const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 1));
const providerInstanceId = ProviderInstanceId.make("claude");

const threads = [
  {
    id: ThreadId.make("thread:monodrive"),
    text: "Fix the sync loop in [sync\\_loop.ts](src/sync_loop.ts)",
  },
  { id: ThreadId.make("thread:fsearch"), text: "Index hidden folders too" },
];

const created = (threadId: ThreadId) =>
  ({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:unblock"),
      title: threadId,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "claude-opus-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  }) as const;

const message = (threadId: ThreadId, text: string) =>
  ({
    id: EventId.make(`event:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: at,
      updatedAt: at,
    },
  }) as const;

const layerStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const SEEDED_TABLES = [
  "orchestration_v2_projection_threads",
  "orchestration_v2_projection_messages",
];

const readAll = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const shell = yield* store.getShellSnapshot();
  const records = [];
  for (const thread of threads) {
    const messageId = MessageId.make(`message:${thread.id}`);
    records.push({
      thread: (yield* store.getThreadProjection(thread.id)).thread,
      message: (yield* store.getMessagesById(thread.id, [messageId])).get(messageId),
    });
  }
  return { threads: shell.threads.map((thread) => thread.id).toSorted(), records };
});

const seeded = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  for (const thread of threads) {
    yield* store.apply(created(thread.id));
    yield* store.apply(message(thread.id, thread.text));
  }
  const tables = [];
  for (const table of SEEDED_TABLES) {
    const rows = yield* sql<Record<string, unknown>>`SELECT * FROM ${sql(table)}`;
    tables.push({ table, rows });
  }
  return { tables, read: yield* readAll };
}).pipe(Effect.provide(layerStore));

it.effect.each(EARLIER_SCHEMAS)(
  "a database from before $upstream migrates forward with the same threads and messages",
  ({ version }) =>
    Effect.gen(function* () {
      const expected = yield* seeded;
      assert.deepStrictEqual(
        expected.read.records.map((record) => record.message?.text),
        threads.map((thread) => thread.text),
      );
      yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: version });
        const sql = yield* SqlClient.SqlClient;
        for (const { table, rows } of expected.tables) {
          const columns = new Set(
            (yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info(${table})
          `).map((column) => column.name),
          );
          for (const row of rows) {
            const kept = Object.fromEntries(
              Object.entries(row).filter(([name]) => columns.has(name)),
            );
            yield* sql`INSERT INTO ${sql(table)} ${sql.insert(kept)}`;
          }
        }

        const applied = yield* runMigrations();
        assert.deepStrictEqual(
          applied,
          migrationManifest.filter(([id]) => id > version),
        );
        assert.deepStrictEqual(yield* readAll, expected.read);
      }).pipe(Effect.provide(layerStore));
    }),
);
