import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { decodeThreadHistoryCursor } from "../orchestration-v2/threadHistoryPaging.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { findPositions } from "./find-positions.ts";

const layer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const instanceId = ProviderInstanceId.make("scripted");
const modelSelection = { instanceId, model: "scripted-model" };
const driver = ProviderDriverKind.make("scripted");
const at = DateTime.makeUnsafe(Date.UTC(2026, 0, 1));

const addThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  forkedFrom: { readonly type: "run"; readonly threadId: ThreadId; readonly runId: RunId } | null,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:find"),
      title: threadId,
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: forkedFrom?.threadId ?? null,
        relationshipToParent: forkedFrom === null ? null : "fork",
        rootThreadId: forkedFrom?.threadId ?? threadId,
      },
      forkedFrom,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const runId = RunId.make(`run:${threadId}`);
  const nodeId = NodeId.make(`node:${threadId}`);
  yield* store.apply({
    id: EventId.make(`event:${threadId}:run`),
    type: "run.created",
    threadId,
    runId,
    nodeId,
    driver,
    providerInstanceId: instanceId,
    occurredAt: at,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${threadId}`),
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  const items = Array.from({ length: 3 }, (_, index) =>
    TurnItemId.make(`item:${threadId}:${index}`),
  );
  yield* Effect.forEach(items, (id, index) =>
    store.apply({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId,
      driver,
      occurredAt: at,
      payload: {
        id,
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: `command ${index}`,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "command_execution",
        input: `echo ${index}`,
      },
    }),
  );
  return { runId, items };
});

it.effect(
  "places every entry of a forked thread from one read of its timeline, with ordinals in its cursors",
  () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thread:find-parent");
      const forkId = ThreadId.make("thread:find-fork");
      const parent = yield* addThread(parentId, null);
      const fork = yield* addThread(forkId, {
        type: "run",
        threadId: parentId,
        runId: parent.runId,
      });
      const entryIds = [...parent.items, ...fork.items];
      let indexReads = 0;
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const parentSpan = Option.getOrUndefined(span.parent);
          if (
            options.name === "ProjectionStore.readTimelineIndex" &&
            !(parentSpan?._tag === "Span" && parentSpan.name === options.name)
          )
            indexReads += 1;
          return span;
        },
      });
      const positions = yield* findPositions({
        threadId: forkId,
        snapshotSequence: 7,
        entryIds,
      }).pipe(Effect.withTracer(tracer));

      assert.strictEqual(indexReads, 1);
      assert.deepEqual(
        entryIds.map((entryId) => {
          const found = positions.get(entryId);
          const cursor =
            found === undefined ? undefined : decodeThreadHistoryCursor(found.historyCursor);
          return { position: found?.position, item: cursor?.si, ordinal: cursor?.p };
        }),
        [
          { position: 0, item: parent.items[0], ordinal: 1 },
          { position: 1, item: parent.items[1], ordinal: 2 },
          { position: 2, item: parent.items[2], ordinal: 3 },
          { position: 4, item: fork.items[0], ordinal: 1 },
          { position: 5, item: fork.items[1], ordinal: 2 },
          { position: 6, item: fork.items[2], ordinal: 3 },
        ],
      );
    }).pipe(Effect.provide(layer)),
);
