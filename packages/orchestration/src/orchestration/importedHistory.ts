// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/importedHistory.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { EventId, MessageId, TurnItemId, type ThreadId } from "@unblock/orchestration-contracts/baseSchemas";
import type { ChatAttachment } from "@unblock/orchestration-contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@unblock/orchestration-contracts/composerContext";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@unblock/orchestration-contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/** One message of a conversation that happened before its thread ran here. */
export interface ImportedHistoryMessage {
  readonly role: "user" | "assistant" | "reasoning";
  readonly text: string;
  readonly createdAt: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly context?: OrchestrationMessageContext | undefined;
}

/**
 * The context a message keeps in another environment. Its files do not move with it, and guest
 * attribution names a share only the environment that opened it can vouch for.
 */
export function importableContext(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  const records = context?.records
    .filter(({ kind }) => kind !== "image" && kind !== "file")
    .map((record) => {
      if (
        record.kind !== "preview-annotation" ||
        !("screenshotContextId" in record) ||
        record.screenshotContextId === undefined
      ) {
        return record;
      }
      const { screenshotContextId: _removed, ...annotation } = record;
      return annotation;
    });
  return records?.length ? { version: 1, records } : undefined;
}

const suffixOf = (index: number) => String(index).padStart(6, "0");

export const importedMessageId = (threadId: ThreadId, index: number) =>
  MessageId.make(`${threadId}:${suffixOf(index)}`);

/**
 * The run-less events for one imported message. A thread marked `v1_import` hands these to its
 * first run as context. `prefix` names the importer, so two importers' ids never collide.
 */
export function importedMessageEvents(input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistoryMessage;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const ordinal = input.index + 1;
  const suffix = suffixOf(input.index);
  const messageId = importedMessageId(input.threadId, input.index);
  const turnItemId = TurnItemId.make(`${input.prefix}:turn-item:${input.threadId}:${suffix}`);
  const at = DateTime.makeUnsafe(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(turnItemId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const context =
    input.message.role === "user" ? importableContext(input.message.context) : undefined;
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: input.message.attachments ?? [],
    ...(context ? { context } : {}),
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: input.message.attachments ?? [],
          ...(context ? { context } : {}),
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          ...(input.message.attachments?.length ? { attachments: input.message.attachments } : {}),
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${input.prefix}:message:${input.threadId}:${suffix}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}
