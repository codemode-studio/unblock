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

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";

const SCHEMA_BEFORE_ECC3BA72 = 133;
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

const layer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.layer(layer)("a database from before ecc3ba72", (layered) => {
  layered.effect("migrates forward and still reads the same threads and messages", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: SCHEMA_BEFORE_ECC3BA72 });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      for (const thread of threads) {
        yield* store.apply(created(thread.id));
        yield* store.apply(message(thread.id, thread.text));
      }
      const read = Effect.gen(function* () {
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
      const before = yield* read;
      assert.deepStrictEqual(before.threads, threads.map((thread) => thread.id).toSorted());
      assert.deepStrictEqual(
        before.records.map((record) => record.message?.text),
        threads.map((thread) => thread.text),
      );

      assert.deepStrictEqual(yield* runMigrations(), [
        [134, "RefreshLinkLabelSearchText"],
        [135, "ScheduledTaskGateScript"],
      ]);

      assert.deepStrictEqual(yield* read, before);
    }),
  );
});
