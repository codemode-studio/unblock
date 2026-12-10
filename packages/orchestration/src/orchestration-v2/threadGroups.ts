// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/threadGroups.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@ade/orchestration-contracts";

const NAME_MAX_LENGTH = 80;

/** A thread title as a group name: one line, within the length limit, never empty. */
const groupName = (title: string) => {
  let name = "";
  for (const character of title.replace(/[\p{Cc}\s]+/gu, " ").trim()) {
    if (name.length + character.length > NAME_MAX_LENGTH) break;
    name += character;
  }
  return name.trim() || "Thread group";
};

/**
 * A new group for an ungrouped thread and the thread it just launched or forked, named after it.
 * Undefined for a thread that thread lists show under another thread or run. The id is new each
 * time, so a thread the user took out of a group never rejoins the threads it left there.
 */
export const newGroupFor = (
  thread: Pick<OrchestrationV2ThreadShell, "title" | "lineage" | "delegatedFrom" | "workflowRun">,
): ThreadGroup | undefined =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null
    ? { id: NodeCrypto.randomUUID(), name: groupName(thread.title) }
    : undefined;
