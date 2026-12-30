import { type Caller, fenced } from "@unblock/contracts/caller";
import {
  OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadStreamItem,
} from "@unblock/orchestration-contracts";
import * as AssistantTextHub from "@unblock/orchestration/host/assistant-text-hub";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import {
  coalesceLiveUpdatedEvents,
  coalesceThreadLiveStream,
} from "@unblock/orchestration/orchestration/ThreadLiveEventCoalescer";
import * as ThreadViewers from "@unblock/orchestration/orchestration/ThreadViewers";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import {
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "@unblock/orchestration/orchestration/threadHistoryPaging";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
  threadReplayEncodedBytes,
  withLiveTextDeltas,
} from "@unblock/orchestration/orchestration/ThreadStream";
import {
  compactThreadStreamItemForWire,
  makeLiveBodyDeduper,
  projectDomainEventForWire,
  projectThreadProjectionForWire,
  threadStreamEventItem,
} from "@unblock/orchestration/orchestration/WireProjection";
import { dedupeSnapshotBodies } from "@unblock/orchestration-shared/orchestrationV2DedupedBodies";
import { Stream as UnblockStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Stream from "effect/Stream";

import * as Fence from "./fence.ts";
import * as ThreadRead from "./thread-read.ts";

export const Input = OrchestrationV2SubscribeThreadInput.mapFields(
  Struct.omit(["afterSequence", "requestCompletionMarker"]),
);
export type Input = typeof Input.Type;

class ThreadStreamFailed extends Schema.TaggedError<ThreadStreamFailed>()("ThreadStreamFailed", {
  message: Schema.String,
}) {}

const failed = (message: string) => () => new ThreadStreamFailed({ message });

const sequenced = (
  item: OrchestrationV2ThreadStreamItem,
): Result.Result<UnblockStream.Sequenced<OrchestrationV2ThreadStreamItem>, void> => {
  if (item.kind === "snapshot") return Result.succeed({ sequence: item.snapshotSequence, item });
  return "sequence" in item && typeof item.sequence === "number"
    ? Result.succeed({ sequence: item.sequence, item })
    : Result.failVoid;
};

export const subscribe = (input: Input, after: number | undefined, caller: Caller) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const assistantText = yield* AssistantTextHub.AssistantTextHub;
      yield* (yield* ThreadViewers.ThreadViewers).view(input.threadId);
      const dedupeBodies = input.acceptDedupedBodies === true;
      const textDeltas = input.acceptTextDeltas === true;
      const liveText = textDeltas && input.acceptLiveText === true;
      const compactItemBodies = input.acceptCompactItemBodies === true;
      const pruneOffWindowMessages =
        input.acceptBoundedSnapshot === true && input.acceptPrunedOffWindowMessages === true;
      // Read before the stream starts, so a link's own event can be told from an adopted thread's.
      const readable = fenced(caller)
        ? Fence.eventsReadBy(
            caller,
            (yield* threadManagement
              .getThreadShell(input.threadId)
              .pipe(Effect.mapError(failed(`Failed to load thread ${input.threadId}`)))) ?? {},
          )
        : undefined;
      const liveTexts = liveText ? yield* assistantText.subscribe(input.threadId) : undefined;
      const withLiveDedupe = <E, R>(
        stream: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
      ) => {
        const forCaller =
          readable === undefined
            ? stream
            : Stream.filterMap(stream, (item) => {
                if (item.kind !== "event" || !("payload" in item.event)) {
                  return Result.succeed(item);
                }
                const event = readable(item.event);
                return event === undefined ? Result.failVoid : Result.succeed({ ...item, event });
              });
        const forClients = Stream.map(forCaller, ThreadRead.streamItemForClients);
        const withDeltas = !textDeltas
          ? forClients
          : liveTexts === undefined
            ? withLiveTextDeltas(forClients)
            : withLiveTextDeltas(
                Stream.merge(forClients, liveTexts, { haltStrategy: "left" }),
                (target, id) => assistantText.latest(input.threadId, target, id),
              );
        const compacted = compactItemBodies
          ? Stream.map(withDeltas, compactThreadStreamItemForWire)
          : withDeltas;
        return dedupeBodies
          ? Stream.suspend(() => Stream.map(compacted, makeLiveBodyDeduper()))
          : compacted;
      };

      yield* threadManagement
        .ensureLegacyTranscript(input.threadId)
        .pipe(Effect.mapError(failed(`Failed to hydrate migrated thread ${input.threadId}`)));

      const eventStreamFrom = (afterSequence: number) =>
        threadManagement
          .streamStoredEventsFrom({ threadId: input.threadId, afterSequence })
          .pipe(
            Stream.map(threadStreamEventItem),
            coalesceThreadLiveStream,
            Stream.mapError(failed(`Failed while streaming thread ${input.threadId}`)),
          );

      const loadReplayThrough = (afterSequence: number, throughSequence: number) =>
        applicationEvents
          .readAgentEvents({
            threadId: input.threadId,
            afterSequence,
            throughSequence,
            limit: THREAD_RESUME_MAX_REPLAY_EVENTS + 1,
            skipUnknownEventTypes: true,
          })
          .pipe(
            Stream.map((stored) => ({
              kind: "event" as const,
              sequence: stored.sequence,
              event: projectDomainEventForWire(stored.event),
            })),
            Stream.runCollect,
            Effect.map((items) => Array.from(items)),
            Effect.mapError(failed(`Failed while replaying thread ${input.threadId}`)),
          );

      const initialThenLive = (
        items: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
        liveAfterSequence: number,
      ) =>
        Stream.fromIterable(items).pipe(
          Stream.concat(eventStreamFrom(liveAfterSequence)),
          withLiveDedupe,
        );

      const snapshotThenLive = Effect.gen(function* () {
        const useBoundedSnapshot = input.acceptBoundedSnapshot === true;
        const loaded = yield* (
          useBoundedSnapshot
            ? threadManagement.getThreadSnapshotWindow(input.threadId, {
                rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                deferWork:
                  input.acceptDeferredWork === true
                    ? input.acceptDeferredTurns === true
                      ? "turn"
                      : true
                    : false,
                pruneOffWindowMessages,
                userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
              })
            : threadManagement.getThreadSnapshot(input.threadId)
        ).pipe(Effect.mapError(failed(`Failed to load thread ${input.threadId}`)));
        const snapshot = {
          ...loaded,
          projection: Fence.projectionReadBy(caller, loaded.projection),
        };
        const { snapshotSequence } = snapshot;
        const snapshotItem: OrchestrationV2ThreadStreamItem = useBoundedSnapshot
          ? buildBoundedThreadStreamSnapshot({
              ...snapshot,
              compactTurnItems: input.acceptCompactTurnItems === true,
              dedupeBodies,
              compactIds: input.acceptCompactIds === true,
              compactItemBodies,
              pruneOffWindowMessages,
            })
          : (() => {
              const projection = projectThreadProjectionForWire(snapshot.projection, {
                compactItemBodies,
              });
              return {
                kind: "snapshot" as const,
                snapshotSequence,
                projection: dedupeBodies ? dedupeSnapshotBodies(projection) : projection,
              };
            })();
        return initialThenLive([snapshotItem], snapshotSequence);
      });

      if (after === undefined || (liveText && assistantText.holds(input.threadId))) {
        return yield* snapshotThenLive;
      }

      const prepareFailed = failed(`Failed to prepare the replay of thread ${input.threadId}`);
      const highWater = yield* applicationEvents
        .latestAgentSequence(input.threadId)
        .pipe(Effect.mapError(prepareFailed));
      const prunedThrough = yield* applicationEvents.prunedThroughSequence.pipe(
        Effect.mapError(prepareFailed),
      );
      if (after > highWater || (after < highWater && after < prunedThrough)) {
        return yield* snapshotThenLive;
      }
      const stats = yield* applicationEvents
        .getAgentReplayStats({
          threadId: input.threadId,
          afterSequence: after,
          throughSequence: highWater,
          maxEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
        })
        .pipe(Effect.mapError(prepareFailed));
      if (
        stats.eventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
        !isThreadReplayRawPayloadSafe(stats.rawPayloadBytes)
      ) {
        return yield* snapshotThenLive;
      }
      if (stats.hasCreateEvent) {
        const shell = yield* threadManagement
          .getThreadShell(input.threadId)
          .pipe(Effect.mapError(prepareFailed));
        if (shell !== null) return yield* snapshotThenLive;
      }
      const replayed = yield* loadReplayThrough(after, highWater);
      if (
        after < highWater &&
        after <
          (yield* applicationEvents.prunedThroughSequence.pipe(Effect.mapError(prepareFailed)))
      ) {
        return yield* snapshotThenLive;
      }
      const deletion = replayed.findLastIndex((item) => item.event.type === "thread.deleted");
      const replay = coalesceLiveUpdatedEvents(
        deletion === -1 ? replayed : replayed.slice(deletion),
      );
      const plan = decideThreadResume({
        afterSequence: after,
        highWater,
        replayEventCount: replay.length,
        replayEncodedBytes: threadReplayEncodedBytes(replay),
      });
      if (plan.mode === "snapshot") return yield* snapshotThenLive;
      return initialThenLive(replay, highWater);
    }),
  ).pipe(Stream.filterMap(sequenced));
