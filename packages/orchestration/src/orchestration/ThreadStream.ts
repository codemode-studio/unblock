// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/ThreadStream.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { MessageId, PlanId, TurnItemId } from "@unblock/orchestration-contracts/baseSchemas";
import {
  OrchestrationV2ConversationMessage,
  OrchestrationV2PlanArtifact,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ThreadTextDelta,
} from "@unblock/orchestration-contracts/orchestrationV2";
import type * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { LiveText, LiveTextFrame } from "../host/assistant-text-hub.ts";
import { omitLocalVisibleTurnItems } from "@unblock/orchestration-shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@unblock/orchestration-shared/orchestrationV2DedupedBodies";

import { extendsPrefix } from "./assistantStreaming.ts";
import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import {
  buildBoundedThreadProjection,
  type BoundedProjectionResult,
  type DetachedPrompt,
} from "./threadHistoryPaging.ts";
import {
  capProjectionCheckpointFilesForWire,
  compactProjectionItemBodiesForWire,
  projectThreadProjectionForWire,
} from "./WireProjection.ts";

export const THREAD_RESUME_MAX_REPLAY_EVENTS = 128;

export const THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES = 1_048_576;

/** Decoded objects and temporary strings exceed stored JSON size, even before wire slimming. */
const THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES = 1_048_576;

export function isThreadReplayRawPayloadSafe(rawPayloadBytes: number): boolean {
  return rawPayloadBytes <= THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES;
}

export function threadReplayEncodedBytes(
  items: ReadonlyArray<unknown>,
  limit: number = THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
): number {
  let total = 0;
  for (const item of items) {
    if (item !== null && typeof item === "object") {
      total += estimateSerializedBytes(item);
    } else {
      const encoded = JSON.stringify(item);
      total += Buffer.byteLength(encoded ?? "", "utf8");
    }
    if (total > limit) break;
  }
  return total;
}

type ThreadSnapshotStreamItem = Extract<
  OrchestrationV2ThreadStreamItem,
  { readonly kind: "snapshot" }
>;

export function boundedSnapshotResponseFields(input: {
  readonly bounded: BoundedProjectionResult;
  readonly compactTurnItems: boolean;
  readonly dedupeBodies: boolean;
  readonly compactIds: boolean;
  readonly compactItemBodies?: boolean;
}) {
  const { bounded } = input;
  const capped = capProjectionCheckpointFilesForWire(bounded.projection);
  const compacted =
    input.compactItemBodies === true ? compactProjectionItemBodiesForWire(capped) : capped;
  // Dedupe keeps shared items one object, which the compaction's identity check needs.
  const projection = input.dedupeBodies ? dedupeSnapshotBodies(compacted) : compacted;
  const compactProjection = input.compactTurnItems ? omitLocalVisibleTurnItems(projection) : null;
  return {
    projection: compactProjection ?? projection,
    historyCursor: bounded.historyCursor,
    hasMoreHistory: bounded.hasMoreHistory,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    ...(bounded.historyGapCursor === undefined
      ? {}
      : { historyGapCursor: bounded.historyGapCursor }),
    ...(compactProjection === null ? {} : { turnItemsOmitLocalVisible: true as const }),
    ...(input.compactIds ? { idTable: true as const } : {}),
  };
}

export function buildBoundedThreadStreamSnapshot(input: {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly compactTurnItems?: boolean;
  readonly dedupeBodies?: boolean;
  readonly compactIds?: boolean;
  readonly compactItemBodies?: boolean;
  readonly pruneOffWindowMessages?: boolean;
  readonly detachedPrompt?: DetachedPrompt | undefined;
}): ThreadSnapshotStreamItem {
  const bounded = buildBoundedThreadProjection({
    snapshotSequence: input.snapshotSequence,
    projection: projectThreadProjectionForWire(input.projection),
    pruneOffWindowMessages: input.pruneOffWindowMessages === true,
    detachedPrompt: input.detachedPrompt,
  });
  return {
    kind: "snapshot",
    snapshotSequence: input.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded,
      compactTurnItems: input.compactTurnItems === true,
      dedupeBodies: input.dedupeBodies === true,
      compactIds: input.compactIds === true,
      compactItemBodies: input.compactItemBodies === true,
    }),
  };
}

export type ThreadResumePlan =
  | {
      readonly mode: "replay";
      readonly afterSequence: number;
      readonly throughSequence: number;
    }
  | { readonly mode: "snapshot" };

/** Bound event count and encoded bytes; replace excessive replay with one current snapshot. */
export function decideThreadResume(input: {
  readonly afterSequence: number;
  readonly highWater: number;
  readonly replayEventCount: number;
  readonly replayEncodedBytes: number;
}): ThreadResumePlan {
  if (
    input.afterSequence > input.highWater ||
    input.replayEventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
    input.replayEncodedBytes > THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES
  ) {
    return { mode: "snapshot" };
  }
  return {
    mode: "replay",
    afterSequence: input.afterSequence,
    throughSequence: input.highWater,
  };
}

const LIVE_TEXT_DELTA_MEMORY = 32;

function deltaValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (DateTime.isDateTime(left) && DateTime.isDateTime(right)) {
    return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index++) {
      if (!deltaValuesEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftObj = left as Readonly<Record<string, unknown>>;
  const rightObj = right as Readonly<Record<string, unknown>>;
  let leftCount = 0;
  for (const key in leftObj) {
    if (!Object.hasOwn(leftObj, key)) continue;
    leftCount++;
    if (!Object.hasOwn(rightObj, key) || !deltaValuesEqual(leftObj[key], rightObj[key])) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key in rightObj) {
    if (Object.hasOwn(rightObj, key)) rightCount++;
  }
  return leftCount === rightCount;
}

function sameRecordExcept(
  left: object,
  right: object,
  ignore1: string,
  ignore2?: string,
  ignore3?: string,
  ignore4?: string,
  ignore5?: string,
): boolean {
  const leftObj = left as Readonly<Record<string, unknown>>;
  const rightObj = right as Readonly<Record<string, unknown>>;
  let leftCount = 0;
  for (const key in leftObj) {
    if (!Object.hasOwn(leftObj, key)) continue;
    leftCount++;
    if (
      key === ignore1 ||
      key === ignore2 ||
      key === ignore3 ||
      key === ignore4 ||
      key === ignore5
    ) {
      continue;
    }
    if (!Object.hasOwn(rightObj, key) || !deltaValuesEqual(leftObj[key], rightObj[key])) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key in rightObj) {
    if (!Object.hasOwn(rightObj, key)) continue;
    rightCount++;
    if (
      key !== ignore1 &&
      key !== ignore2 &&
      key !== ignore3 &&
      key !== ignore4 &&
      key !== ignore5 &&
      !Object.hasOwn(leftObj, key)
    ) {
      return false;
    }
  }
  return leftCount === rightCount;
}

type StreamableTextTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" | "reasoning" | "proposed_plan" }
>;
type StreamableProposedPlan = Extract<
  OrchestrationV2PlanArtifact,
  { readonly kind: "proposed_plan" }
>;
type ThreadEventStreamItem = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;
type LiveTextLookup = (target: LiveText["target"], id: string) => LiveText | undefined;

function rememberBounded<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_TEXT_DELTA_MEMORY) {
    memory.delete(memory.keys().next().value as K);
  }
}

function sameInstant(left: DateTime.Utc, right: DateTime.Utc): boolean {
  return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
}

function sameNullableInstant(left: DateTime.Utc | null, right: DateTime.Utc | null): boolean {
  return left === right || (left !== null && right !== null && sameInstant(left, right));
}

function isStreamableTextTurnItem(item: OrchestrationV2TurnItem): item is StreamableTextTurnItem {
  return (
    item.type === "assistant_message" || item.type === "reasoning" || item.type === "proposed_plan"
  );
}

function isStreamableProposedPlan(
  plan: OrchestrationV2PlanArtifact,
): plan is StreamableProposedPlan {
  return plan.kind === "proposed_plan" && (plan.status === "draft" || plan.status === "active");
}

function turnItemText(item: StreamableTextTurnItem): string {
  return item.type === "proposed_plan" ? item.markdown : item.text;
}

function sameTurnItemExceptStreamingFields(
  previous: StreamableTextTurnItem,
  next: StreamableTextTurnItem,
): boolean {
  if (previous.type !== next.type) {
    return false;
  }
  if (previous.type === "proposed_plan") {
    return sameRecordExcept(
      previous,
      next,
      "markdown",
      "updatedAt",
      "streaming",
      "status",
      "completedAt",
    );
  }
  return sameRecordExcept(
    previous,
    next,
    "text",
    "updatedAt",
    "streaming",
    "status",
    "completedAt",
  );
}

function matchMessageDelta(
  previous: OrchestrationV2ConversationMessage | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "message.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !previous.streaming ||
    previous.id !== next.id ||
    previous.role !== next.role ||
    !extendsPrefix(next.text, previous.text) ||
    !sameRecordExcept(previous, next, "text", "updatedAt", "streaming")
  ) {
    return null;
  }
  return {
    offset: previous.text.length,
    chunk: next.text.slice(previous.text.length),
    done: !next.streaming,
    occurredAt: item.event.occurredAt,
    updatedAt: next.updatedAt,
    next,
  } as const;
}

function matchTurnItemDelta(
  previous: StreamableTextTurnItem | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "turn-item.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !isStreamableTextTurnItem(next) ||
    previous.type !== next.type ||
    !previous.streaming ||
    previous.status !== "running" ||
    (next.type === "assistant_message" && next.textOmitted === true)
  ) {
    return null;
  }
  let done = false;
  if (next.streaming) {
    if (next.status !== "running" || !sameNullableInstant(next.completedAt, previous.completedAt)) {
      return null;
    }
  } else {
    if (
      next.status !== "completed" ||
      next.completedAt === null ||
      !sameInstant(next.completedAt, next.updatedAt)
    ) {
      return null;
    }
    done = true;
  }
  const previousText = turnItemText(previous);
  const nextText = turnItemText(next);
  if (
    !extendsPrefix(nextText, previousText) ||
    !sameTurnItemExceptStreamingFields(previous, next)
  ) {
    return null;
  }
  return {
    offset: previousText.length,
    chunk: nextText.slice(previousText.length),
    done,
    occurredAt: item.event.occurredAt,
    updatedAt: next.updatedAt,
    next,
  } as const;
}

function matchPlanDelta(
  previous: StreamableProposedPlan | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "plan.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !isStreamableProposedPlan(next) ||
    previous.status !== next.status ||
    !extendsPrefix(next.markdown, previous.markdown) ||
    !sameRecordExcept(previous, next, "markdown")
  ) {
    return null;
  }
  return {
    offset: previous.markdown.length,
    chunk: next.markdown.slice(previous.markdown.length),
    occurredAt: item.event.occurredAt,
    next,
  } as const;
}

function sequenceOf(item: OrchestrationV2ThreadStreamItem): number | undefined {
  if (item.kind === "snapshot") return item.snapshotSequence;
  return "sequence" in item && typeof item.sequence === "number" ? item.sequence : undefined;
}

function makeLiveTextDeltaBatchEncoder(latestLiveText?: LiveTextLookup): (
  items: Arr.NonEmptyReadonlyArray<OrchestrationV2ThreadStreamItem | LiveTextFrame>,
) => ReadonlyArray<OrchestrationV2ThreadStreamItem> {
  const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
  const turnItems = new Map<TurnItemId, StreamableTextTurnItem>();
  const plans = new Map<PlanId, StreamableProposedPlan>();
  const shown = new Map<string, Pick<LiveText, "text" | "epoch">>();
  let lastSequence: number | undefined;

  const clear = () => {
    messages.clear();
    turnItems.clear();
    plans.clear();
    shown.clear();
  };

  const againstShown = <T extends { readonly id: string; readonly text: string; readonly streaming: boolean }>(
    target: LiveText["target"],
    previous: T | undefined,
    next: T,
  ): { readonly previous: T | undefined; readonly next: T } => {
    const live = shown.get(`${target}:${next.id}`);
    if (previous === undefined || live === undefined) return { previous, next };
    const latest = latestLiveText?.(target, next.id);
    const older =
      next.streaming &&
      !next.text.startsWith(live.text) &&
      (latest === undefined || latest.epoch === live.epoch);
    return {
      previous: { ...previous, text: live.text },
      next: older ? { ...next, text: live.text } : next,
    };
  };

  const settleShown = (target: LiveText["target"], stored: { readonly id: string }, compared: object) => {
    if (compared === stored) shown.delete(`${target}:${stored.id}`);
  };

  const liveDeltas = (
    texts: ReadonlyArray<LiveText>,
    sequence: number | undefined,
  ): Array<OrchestrationV2ThreadTextDelta> => {
    if (sequence === undefined) return [];
    const recordText = (live: LiveText) => {
      if (live.target === "message") return messages.get(live.id)?.text;
      const item = turnItems.get(live.id);
      return item === undefined || item.type === "proposed_plan" ? undefined : item.text;
    };
    const from = (live: LiveText) => {
      const text = shown.get(`${live.target}:${live.id}`)?.text ?? recordText(live);
      return text !== undefined && live.text.length > text.length && live.text.startsWith(text)
        ? text
        : undefined;
    };
    const deltas: Array<OrchestrationV2ThreadTextDelta> = [];
    const fused = new Set<LiveText>();
    for (const live of texts) {
      if (fused.has(live)) continue;
      const text = from(live);
      if (text === undefined) continue;
      shown.set(`${live.target}:${live.id}`, live);
      const updatedAt = sameInstant(live.updatedAt, live.occurredAt)
        ? {}
        : { updatedAt: live.updatedAt };
      if (live.target === "turn-item") {
        deltas.push({
          kind: "text-delta",
          sequence,
          target: "turn-item",
          id: live.id,
          offset: text.length,
          chunk: live.text.slice(text.length),
          occurredAt: live.occurredAt,
          ...updatedAt,
          live: true,
        });
        continue;
      }
      const mirror = texts.find(
        (other): other is Extract<LiveText, { readonly target: "turn-item" }> =>
          other.target === "turn-item" &&
          other.messageId === live.id &&
          other.text === live.text &&
          from(other) === text,
      );
      if (mirror !== undefined) {
        fused.add(mirror);
        shown.set(`turn-item:${mirror.id}`, mirror);
      }
      deltas.push({
        kind: "text-delta",
        sequence,
        target: "message",
        id: live.id,
        ...(mirror === undefined ? {} : { mirrorItemId: mirror.id }),
        offset: text.length,
        chunk: live.text.slice(text.length),
        occurredAt: live.occurredAt,
        ...updatedAt,
        ...(mirror === undefined || sameInstant(mirror.updatedAt, live.updatedAt)
          ? {}
          : { mirrorUpdatedAt: mirror.updatedAt }),
        live: true,
      });
    }
    return deltas;
  };

  const latestFor = (learned: ReadonlyArray<readonly [LiveText["target"], string]>) =>
    learned.flatMap(([target, id]) => {
      const live = latestLiveText?.(target, id);
      return live === undefined ? [] : [live];
    });

  const recordMessage = (message: OrchestrationV2ConversationMessage) => {
    if (message.streaming) rememberBounded(messages, message.id, message);
    else messages.delete(message.id);
  };

  const recordTurnItem = (turnItem: OrchestrationV2TurnItem) => {
    if (
      isStreamableTextTurnItem(turnItem) &&
      turnItem.streaming &&
      turnItem.status === "running" &&
      !(turnItem.type === "assistant_message" && turnItem.textOmitted === true)
    ) {
      rememberBounded(turnItems, turnItem.id, turnItem);
      return;
    }
    turnItems.delete(turnItem.id);
  };

  const recordPlan = (plan: OrchestrationV2PlanArtifact) => {
    if (isStreamableProposedPlan(plan)) rememberBounded(plans, plan.id, plan);
    else plans.delete(plan.id);
  };

  const seedFromSnapshot = (snapshot: ThreadSnapshotStreamItem) => {
    clear();
    const messageTextById = new Map(
      snapshot.projection.messages.map((message) => [message.id, message.text] as const),
    );
    for (const message of snapshot.projection.messages) {
      if (message.streaming) rememberBounded(messages, message.id, message);
    }
    for (const plan of snapshot.projection.plans) {
      if (isStreamableProposedPlan(plan)) rememberBounded(plans, plan.id, plan);
    }
    // Snapshots can omit local visible turnItems and blank mirrored message text; mirror what the client restores.
    const seedTurnItem = (turnItem: OrchestrationV2TurnItem) => {
      if (
        !isStreamableTextTurnItem(turnItem) ||
        !turnItem.streaming ||
        turnItem.status !== "running"
      ) {
        return;
      }
      if (turnItem.type === "assistant_message" && turnItem.textOmitted === true) {
        const restoredText = messageTextById.get(turnItem.messageId);
        if (restoredText === undefined) return;
        const { textOmitted: _textOmitted, ...rest } = turnItem;
        rememberBounded(turnItems, turnItem.id, { ...rest, text: restoredText });
        return;
      }
      rememberBounded(turnItems, turnItem.id, turnItem);
    };
    for (const turnItem of snapshot.projection.turnItems) seedTurnItem(turnItem);
    if (snapshot.turnItemsOmitLocalVisible === true) {
      for (const row of snapshot.projection.visibleTurnItems) {
        if (row.visibility === "local" || row.sourceThreadId === snapshot.projection.thread.id) {
          seedTurnItem(row.item);
        }
      }
    }
  };

  const turnItemAgainstShown = (
    previous: StreamableTextTurnItem | undefined,
    next: OrchestrationV2TurnItem,
  ) =>
    previous === undefined ||
    previous.type === "proposed_plan" ||
    (next.type !== "assistant_message" && next.type !== "reasoning")
      ? { previous, next }
      : againstShown("turn-item", previous, next);

  return (items) => {
    const out: Array<OrchestrationV2ThreadStreamItem> = [];
    const currentSequence = () => {
      for (let index = out.length - 1; index >= 0; index -= 1) {
        const sequence = sequenceOf(out[index]!);
        if (sequence !== undefined) return sequence;
      }
      return lastSequence;
    };
    const learned: Array<readonly [LiveText["target"], string]> = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.kind === "live-text") {
        out.push(...liveDeltas(item.texts, currentSequence()));
        continue;
      }
      if (item.kind === "snapshot") {
        seedFromSnapshot(item);
        out.push(item);
        learned.push(
          ...Array.from(messages.keys(), (id) => ["message", id] as const),
          ...Array.from(turnItems.values()).flatMap((turnItem) =>
            turnItem.type === "proposed_plan" ? [] : [["turn-item", turnItem.id] as const],
          ),
        );
        continue;
      }
      if (item.kind !== "event") {
        out.push(item);
        continue;
      }
      const { event } = item;
      if (event.type === "thread.deleted") {
        clear();
        out.push(item);
        continue;
      }
      if (event.type === "message.updated") {
        const compared = againstShown("message", messages.get(event.payload.id), event.payload);
        const matched = matchMessageDelta(compared.previous, {
          ...item,
          event: { ...event, payload: compared.next },
        });
        if (matched === null) {
          const unknown = !messages.has(event.payload.id);
          recordMessage(event.payload);
          shown.delete(`message:${event.payload.id}`);
          out.push(item);
          if (unknown && messages.has(event.payload.id)) learned.push(["message", event.payload.id]);
          continue;
        }
        const nextItem = items[index + 1];
        if (
          nextItem !== undefined &&
          nextItem.kind === "event" &&
          nextItem.event.type === "turn-item.updated" &&
          nextItem.event.threadId === event.threadId &&
          nextItem.sequence >= item.sequence &&
          nextItem.event.payload.type === "assistant_message" &&
          nextItem.event.payload.messageId === event.payload.id
        ) {
          const mirrorCompared = turnItemAgainstShown(
            turnItems.get(nextItem.event.payload.id),
            nextItem.event.payload,
          );
          const mirror = matchTurnItemDelta(mirrorCompared.previous, {
            ...nextItem,
            event: { ...nextItem.event, payload: mirrorCompared.next },
          });
          if (
            mirror !== null &&
            mirror.offset === matched.offset &&
            mirror.chunk === matched.chunk &&
            mirror.done === matched.done
          ) {
            recordMessage(event.payload);
            settleShown("message", event.payload, compared.next);
            recordTurnItem(nextItem.event.payload);
            settleShown("turn-item", nextItem.event.payload, mirrorCompared.next);
            const occurredAt = mirror.occurredAt;
            const delta: OrchestrationV2ThreadTextDelta = {
              kind: "text-delta",
              sequence: nextItem.sequence,
              target: "message",
              id: matched.next.id,
              mirrorItemId: mirror.next.id,
              offset: matched.offset,
              chunk: matched.chunk,
              occurredAt,
              ...(sameInstant(matched.updatedAt, occurredAt)
                ? {}
                : { updatedAt: matched.updatedAt }),
              ...(sameInstant(mirror.updatedAt, matched.updatedAt)
                ? {}
                : { mirrorUpdatedAt: mirror.updatedAt }),
              ...(matched.done ? { done: true as const } : {}),
            };
            out.push(delta);
            index += 1;
            continue;
          }
        }
        recordMessage(event.payload);
        settleShown("message", event.payload, compared.next);
        const delta: OrchestrationV2ThreadTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "message",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...(sameInstant(matched.updatedAt, matched.occurredAt)
            ? {}
            : { updatedAt: matched.updatedAt }),
          ...(matched.done ? { done: true as const } : {}),
        };
        out.push(delta);
        continue;
      }
      if (event.type === "plan.updated") {
        const matched = matchPlanDelta(plans.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordPlan(event.payload);
          out.push(item);
          continue;
        }
        const nextItem = items[index + 1];
        if (
          nextItem !== undefined &&
          nextItem.kind === "event" &&
          nextItem.event.type === "turn-item.updated" &&
          nextItem.event.threadId === event.threadId &&
          nextItem.sequence >= item.sequence &&
          nextItem.event.payload.type === "proposed_plan" &&
          nextItem.event.payload.planId === event.payload.id
        ) {
          const mirror = matchTurnItemDelta(turnItems.get(nextItem.event.payload.id), {
            ...nextItem,
            event: nextItem.event,
          });
          if (
            mirror !== null &&
            !mirror.done &&
            mirror.offset === matched.offset &&
            mirror.chunk === matched.chunk
          ) {
            recordPlan(matched.next);
            recordTurnItem(mirror.next);
            const occurredAt = mirror.occurredAt;
            const delta: OrchestrationV2ThreadTextDelta = {
              kind: "text-delta",
              sequence: nextItem.sequence,
              target: "plan",
              id: matched.next.id,
              mirrorItemId: mirror.next.id,
              offset: matched.offset,
              chunk: matched.chunk,
              occurredAt,
              ...(sameInstant(mirror.updatedAt, occurredAt)
                ? {}
                : { mirrorUpdatedAt: mirror.updatedAt }),
            };
            out.push(delta);
            index += 1;
            continue;
          }
        }
        recordPlan(matched.next);
        const delta: OrchestrationV2ThreadTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "plan",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
        };
        out.push(delta);
        continue;
      }
      if (event.type === "turn-item.updated") {
        const compared = turnItemAgainstShown(turnItems.get(event.payload.id), event.payload);
        const matched = matchTurnItemDelta(compared.previous, {
          ...item,
          event: { ...event, payload: compared.next },
        });
        if (matched === null) {
          const unknown = !turnItems.has(event.payload.id);
          recordTurnItem(event.payload);
          shown.delete(`turn-item:${event.payload.id}`);
          out.push(item);
          if (
            unknown &&
            turnItems.has(event.payload.id) &&
            event.payload.type !== "proposed_plan"
          ) {
            learned.push(["turn-item", event.payload.id]);
          }
          continue;
        }
        recordTurnItem(event.payload);
        settleShown("turn-item", event.payload, compared.next);
        const delta: OrchestrationV2ThreadTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "turn-item",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...(sameInstant(matched.updatedAt, matched.occurredAt)
            ? {}
            : { updatedAt: matched.updatedAt }),
          ...(matched.done ? { done: true as const } : {}),
        };
        out.push(delta);
        continue;
      }
      out.push(item);
    }
    out.push(...liveDeltas(latestFor(learned), currentSequence()));
    lastSequence = currentSequence();
    return out;
  };
}

function isNonEmpty<A>(items: ReadonlyArray<A>): items is Arr.NonEmptyReadonlyArray<A> {
  return items.length > 0;
}

/**
 * Per-subscriber wire encoder: replaces append-only streaming text/reasoning/plan updates with
 * compact `text-delta` items and fuses adjacent mirrored record+turn-item updates into one frame.
 */
export function withLiveTextDeltas<E, R>(
  stream: Stream.Stream<OrchestrationV2ThreadStreamItem | LiveTextFrame, E, R>,
  latestLiveText?: LiveTextLookup,
): Stream.Stream<OrchestrationV2ThreadStreamItem, E, R> {
  return Stream.fromPull(
    Effect.gen(function* () {
      const pull = yield* Stream.toPull(stream);
      const encodeBatch = makeLiveTextDeltaBatchEncoder(latestLiveText);
      return Effect.gen(function* () {
        while (true) {
          const encoded = encodeBatch(yield* pull);
          if (isNonEmpty(encoded)) return encoded;
        }
      });
    }),
  ).pipe(Stream.scoped);
}
