// Follows the order of T3 Code's packages/client-runtime/src/state/threadList.ts
// (filterVisibleThreadListThreads, resolveThreadListSection, partitionThreadList with the
// Working shelf on) and threadListV2.ts (nextSnoozeWakeAfter, the row's woke state) at commit
// 21ac11ad4208a8f314f0a03a0fb1349bc3569169, and threadShell.ts (pendingSubagentRequestsByThread,
// a subagent's request rolled up its chain, without side chats or linked environments) at commit
// ecc3ba72778f1835c1d6df110f4080e387b8f282, https://github.com/pingdotgg/t3code.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-client-runtime/LICENSE-T3CODE.

import {
  CommandId,
  type EnvironmentId,
  IsoDateTime,
  isListedThreadLineage,
  isMovedThreadId,
  isProviderNativeSubagentThread,
  linkOriginIsFenced,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadGroup,
  ThreadId,
} from "@unblock/orchestration-contracts";
import { scratchProjectId } from "@unblock/orchestration/project/ManagedProjectFolders";
import { backgroundWorkNeedsUserAction } from "@unblock/orchestration-shared/orchestrationV2PendingBackgroundWork";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
  resolveThreadWorkingStartedAt,
} from "@unblock/orchestration-client-runtime/state/models";
import {
  inboxActiveOrder,
  isThreadWorking,
} from "@unblock/orchestration-client-runtime/state/threadInbox";
import {
  effectiveSnoozed,
  threadWokeAt,
} from "@unblock/orchestration-client-runtime/state/threadSettled";
import {
  type ActiveOrder,
  activeOrderKeyAt,
  activeSortKeys,
  groupMemberKeys,
  resolveSettledThreadTimestamp,
  toSortableTimestamp,
} from "@unblock/orchestration-client-runtime/state/threadSort";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@unblock/orchestration-client-runtime/state/threadStatus";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  ForkOf,
  forkOf,
  issuesOf,
  moveOf,
  pullRequestOf,
  ThreadIssue,
  tagsOf,
  ThreadMove,
  ThreadPullRequest,
} from "./thread-read.ts";
import { unplacedPinKey } from "./order.ts";

export const Section = Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]);
export type Section = typeof Section.Type;

export const NeedsYou = Schema.Literals(["approval", "input", "request", "failed", "limited"]);

const RowIssue = ThreadIssue.mapFields(({ url: _url, ...fields }) => fields);

const SideChat = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  needsYou: Schema.NullOr(NeedsYou),
  working: Schema.Boolean,
});
type SideChat = typeof SideChat.Type;

export const Row = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  noProject: Schema.optional(Schema.Literal(true)),
  empty: Schema.optional(
    Schema.Literal(true).annotate({
      description: "Present until the thread has anything to show.",
    }),
  ),
  title: Schema.String,
  section: Section,
  orderKey: Schema.String.annotate({
    description: "A section lists its rows by orderKey, then by threadId.",
  }),
  needsYou: Schema.NullOr(NeedsYou),
  unread: Schema.Boolean,
  woke: Schema.Boolean,
  working: Schema.Boolean,
  workingSince: Schema.NullOr(IsoDateTime),
  waitingSince: Schema.optional(
    IsoDateTime.annotate({
      description: "Present while the agent waits on background work, a subagent or a thread.",
    }),
  ),
  updatedAt: IsoDateTime,
  wakesAt: Schema.NullOr(IsoDateTime),
  settledAt: Schema.NullOr(IsoDateTime),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  modelSelection: OrchestrationV2ThreadShell.fields.modelSelection,
  providerInstanceId: ProviderInstanceId,
  runtimeMode: OrchestrationV2ThreadShell.fields.runtimeMode,
  group: Schema.NullOr(ThreadGroup),
  tags: Schema.optional(Schema.Array(Schema.String)),
  move: Schema.optional(ThreadMove),
  pullRequest: Schema.optional(ThreadPullRequest),
  forkOf: Schema.optional(ForkOf),
  sideChats: Schema.optional(
    Schema.Array(SideChat).annotate({
      description: "The thread's side chats with a message, oldest first.",
    }),
  ),
  issues: Schema.optional(Schema.Array(RowIssue)),
  titling: Schema.optional(
    Schema.Literal(true).annotate({
      description: "Present while an agent writes the thread's title.",
    }),
  ),
  titleFailure: Schema.optional(
    Schema.Struct({ requestId: CommandId, reason: Schema.String }).annotate({
      description: "Why no new title was written when one was last asked for.",
    }),
  ),
  arrived: Schema.optional(
    Schema.Struct({
      from: Schema.String.annotate({ description: "The link the thread moved here over." }),
      fenced: Schema.Boolean,
    }),
  ),
});
export type Row = typeof Row.Type;

const needsYou = Schema.is(NeedsYou);

const isChildRunLive = (thread: OrchestrationV2ThreadShell) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

const requestOf = (thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null => {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh") return null;
  return kind === "user_input" ? "user_input" : "approval";
};

const waitsOnUser = (thread: OrchestrationV2ThreadShell) =>
  backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);

/** What a delegated task waits on, when only a person can answer it: shown on its parents. */
const subagentRequest = (thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null => {
  if (
    thread.lineage.relationshipToParent !== "subagent" ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  const request =
    (isChildRunLive(thread) ? requestOf(thread) : null) ??
    (waitsOnUser(thread) ? "user_input" : null);
  if (request !== "user_input") return request;
  return thread.pendingRuntimeRequest?.userOnly === true || waitsOnUser(thread)
    ? "user_input"
    : null;
};

/** Each thread with a subagent, at any depth, that waits on the user, and on what. */
const subagentRequests = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
  const requests = new Map<string, PendingSubagentRequest>();
  let byId: ReadonlyMap<string, OrchestrationV2ThreadShell> | undefined;
  for (const child of threads) {
    const request = subagentRequest(child);
    if (request === null) continue;
    byId ??= new Map(threads.map((thread) => [thread.id, thread] as const));
    const seen = new Set<string>([child.id]);
    let parentId = child.lineage.parentThreadId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      if (requests.get(parentId) !== "approval") requests.set(parentId, request);
      const parent = byId.get(parentId);
      parentId =
        parent?.lineage.relationshipToParent === "subagent" ? parent.lineage.parentThreadId : null;
    }
  }
  return requests;
};
const WORKING = new Set(["preparing", "working"]);

/** Each thread's side chats that were used, in the order they were started. */
const sideChatsByThread = (
  environmentId: EnvironmentId,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  requests: ReadonlyMap<string, PendingSubagentRequest>,
): ReadonlyMap<string, ReadonlyArray<SideChat>> => {
  const used = threads.filter(
    (thread) =>
      thread.lineage.sideChat === true &&
      thread.lineage.parentThreadId !== null &&
      thread.latestRunId !== null &&
      thread.archivedAt === null,
  );
  if (used.length === 0) return new Map();
  const chats = used
    .map((shell) => ({
      shell,
      chat: presentThreadShell(environmentId, shell, requests.get(shell.id) ?? null),
    }))
    .toSorted(
      (left, right) =>
        createdMs(left.chat) - createdMs(right.chat) || (left.chat.id < right.chat.id ? -1 : 1),
    );
  return new Map(
    [...Map.groupBy(chats, ({ shell }) => shell.lineage.parentThreadId!)].map(([parent, own]) => [
      parent,
      own.map(({ chat }) => {
        const status = resolveThreadListRowStatus(chat);
        return {
          threadId: chat.id,
          title: chat.title,
          needsYou: needsYou(status) ? status : null,
          working: WORKING.has(status),
        };
      }),
    ]),
  );
};

const visible = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
  const listed = threads.filter(
    (thread) => thread.archivedAt === null && isListedThreadLineage(thread.lineage),
  );
  const ids = new Set(listed.map((thread) => thread.id));
  return listed.filter(
    (thread) =>
      thread.handoff?.state !== "departed" ||
      thread.handoff.environmentId !== thread.environmentId ||
      !ids.has(thread.handoff.threadId),
  );
};

const sectionOf = (thread: EnvironmentThreadShell, now: string): Section => {
  if (effectiveSnoozed(thread, { now })) return "snoozed";
  if (thread.settledOverride === "settled") return "settled";
  if (thread.pinnedAt != null) return "pinned";
  return !thread.group && isThreadWorking(thread) ? "working" : "active";
};

const sentAt = (thread: EnvironmentThreadShell) =>
  Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(
      (thread.latestUserAuthoredMessageAt === undefined
        ? thread.latestRun?.requestedAt
        : thread.latestUserAuthoredMessageAt) ?? undefined,
    ) ?? 0,
  );

const createdMs = (thread: EnvironmentThreadShell) => toSortableTimestamp(thread.createdAt) ?? 0;

/**
 * As upstream's sortPinnedThreadsByOrderKey: keyed pins by key, then the rest newest first, a
 * group's keyless members oldest first at its oldest member's place; ties by thread id.
 */
const pinnedKeys = (
  pinned: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<EnvironmentThreadShell, string> => {
  const memberKeys = groupMemberKeys(pinned, pinned, (thread) => thread.pinOrderKey ?? null);
  const keyOf = (thread: EnvironmentThreadShell) =>
    memberKeys.has(thread) ? memberKeys.get(thread)! : (thread.pinOrderKey ?? null);
  const groupPlaces = new Map<string, number>();
  for (const thread of pinned) {
    if (thread.group && keyOf(thread) === null) {
      const place = groupPlaces.get(thread.group.id) ?? Infinity;
      groupPlaces.set(thread.group.id, Math.min(place, createdMs(thread)));
    }
  }
  return new Map(
    pinned.map((thread) => {
      const key = keyOf(thread);
      if (key !== null) return [thread, key];
      if (!thread.group) return [thread, `${unplacedPinKey(createdMs(thread))} `];
      const place = unplacedPinKey(groupPlaces.get(thread.group.id)!);
      const created = String(Math.max(createdMs(thread), 0)).padStart(16, "0");
      return [thread, `${place} ${thread.group.id} ${created}`];
    }),
  );
};

const keyOf = (
  section: Section,
  thread: EnvironmentThreadShell,
  sectionKeys: ReadonlyMap<EnvironmentThreadShell, string>,
) => {
  switch (section) {
    case "pinned":
    case "active":
      return sectionKeys.get(thread) ?? "";
    case "working":
      return workingKey(thread);
    case "snoozed":
      return thread.snoozedUntil ?? "";
    case "settled":
      return activeOrderKeyAt(
        toSortableTimestamp(resolveSettledThreadTimestamp(thread) ?? "") ?? 0,
      );
  }
};

const runTimes = (thread: EnvironmentThreadShell) =>
  [thread.latestRun?.requestedAt, thread.latestRun?.completedAt].map(
    (at) => toSortableTimestamp(at ?? undefined) ?? 0,
  );

const storedActiveOrder: ActiveOrder<EnvironmentThreadShell> = {
  ...inboxActiveOrder<EnvironmentThreadShell>(),
  originAt: (thread, formedAt) => {
    const run = runTimes(thread);
    return run.some((at) => at > formedAt) ? formedAt : Math.max(...run);
  },
};

/** Newest message first, except where someone placed a thread since its message and its run. */
const workingKey = (thread: EnvironmentThreadShell) => {
  const sent = sentAt(thread);
  return (
    storedActiveOrder.arrangedKey(thread, Math.max(sent, ...runTimes(thread))) ??
    activeOrderKeyAt(sent)
  );
};

interface Placed {
  readonly thread: EnvironmentThreadShell;
  readonly section: Section;
}

/** As upstream's placePinnedGroups: a pinned member keeps its group's active members in Pinned. */
const withPinnedGroups = (placed: ReadonlyArray<Placed>): ReadonlyArray<Placed> => {
  const pinned = new Set<string>();
  for (const { thread, section } of placed) {
    if (section === "pinned" && thread.group) pinned.add(thread.group.id);
  }
  return pinned.size === 0
    ? placed
    : placed.map((entry) =>
        entry.section === "active" && entry.thread.group && pinned.has(entry.thread.group.id)
          ? { ...entry, section: "pinned" }
          : entry,
      );
};

const GROUPS_FIRST: ReadonlySet<Section> = new Set(["active", "working", "snoozed"]);
const TIES_BY_ID: ReadonlySet<Section> = new Set(["pinned", "settled"]);

/** As upstream's pinned and settled sorters: rows with one key list by thread id, before a group. */
const withTiesById = <T extends Placed & { readonly orderKey: string }>(
  keyed: ReadonlyArray<T>,
): ReadonlyArray<T> => {
  const counts = new Map<string, number>();
  const tieOf = ({ section, orderKey }: T) => `${section} ${orderKey}`;
  for (const entry of keyed) {
    if (TIES_BY_ID.has(entry.section))
      counts.set(tieOf(entry), (counts.get(tieOf(entry)) ?? 0) + 1);
  }
  return keyed.map((entry) =>
    (counts.get(tieOf(entry)) ?? 0) > 1
      ? { ...entry, orderKey: `${entry.orderKey} ${entry.thread.id}` }
      : entry,
  );
};

/**
 * As upstream's adjacentGroupMembers, in the order keys: a group's members list together, in
 * their own order, at the place of the member that lists first, and in Active, Working and Snoozed
 * before every ungrouped row. A space sorts below every character a key starts or goes on with.
 */
const groupOrderKeys = (
  keyed: ReadonlyArray<Placed & { readonly orderKey: string }>,
): ReadonlyMap<EnvironmentThreadShell, string> => {
  const first = new Map<string, { readonly orderKey: string; readonly threadId: string }>();
  for (const { thread, section, orderKey } of keyed) {
    if (!thread.group) continue;
    const block = `${section}:${thread.group.id}`;
    const lead = first.get(block);
    if (
      lead === undefined ||
      orderKey < lead.orderKey ||
      (orderKey === lead.orderKey && thread.id < lead.threadId)
    ) {
      first.set(block, { orderKey, threadId: thread.id });
    }
  }
  const keys = new Map<EnvironmentThreadShell, string>();
  for (const { thread, section, orderKey } of keyed) {
    if (!thread.group) continue;
    const lead = first.get(`${section}:${thread.group.id}`)!;
    const place = `${lead.orderKey} ${lead.threadId} ${orderKey}`;
    keys.set(thread, GROUPS_FIRST.has(section) ? ` ${place}` : place);
  }
  return keys;
};

const woke = (thread: EnvironmentThreadShell, now: string) => {
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return false;
  const wokeAtMs = Date.parse(threadWokeAt(thread, { now }) ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs);
};

/** A wait is part of the work, so it counts from when that started, through each wake. */
const waitingSince = (thread: EnvironmentThreadShell) => {
  const { latestRunWorkStartedAt } = thread.source;
  return (
    resolveThreadWorkingStartedAt(thread) ??
    (latestRunWorkStartedAt && DateTime.formatIso(latestRunWorkStartedAt)) ??
    thread.latestRun?.startedAt ??
    thread.updatedAt
  );
};

const rowOf = (
  thread: EnvironmentThreadShell,
  section: Section,
  orderKey: string,
  now: string,
  tags: OrchestrationV2ThreadShell["tags"],
  sideChats: ReadonlyArray<SideChat> | undefined,
): Row => {
  const status = resolveThreadListRowStatus(thread);
  const working = WORKING.has(status);
  const move = moveOf(thread.handoff);
  const fork = forkOf(thread);
  const pullRequest = pullRequestOf(thread);
  const issues = issuesOf(thread)?.map(({ url: _url, ...issue }) => issue);
  const title = thread.source.lastTitleRegeneration;
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    ...(thread.projectId === scratchProjectId ? { noProject: true as const } : {}),
    ...(thread.visibleItemCount === 0 && !thread.latestRun ? { empty: true as const } : {}),
    title: thread.title,
    section,
    orderKey,
    needsYou: needsYou(status) ? status : null,
    unread: hasUnseenCompletion(thread),
    woke: woke(thread, now),
    working,
    workingSince: working ? resolveThreadWorkingStartedAt(thread) : null,
    ...(status === "waiting" ? { waitingSince: waitingSince(thread) } : {}),
    updatedAt: thread.updatedAt,
    wakesAt: section === "snoozed" ? thread.snoozedUntil : null,
    settledAt: section === "settled" ? thread.settledAt : null,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    modelSelection: thread.modelSelection,
    providerInstanceId: thread.providerInstanceId,
    runtimeMode: thread.runtimeMode,
    group: thread.group ?? null,
    ...tagsOf({ tags }),
    ...(move === undefined ? {} : { move }),
    ...(pullRequest === undefined ? {} : { pullRequest }),
    ...(fork === undefined ? {} : { forkOf: fork }),
    ...(sideChats === undefined ? {} : { sideChats }),
    ...(issues === undefined ? {} : { issues }),
    ...(thread.source.titleRegeneration == null ? {} : { titling: true as const }),
    ...(title?.status === "failed"
      ? {
          titleFailure: {
            requestId: title.requestId,
            reason: title.message ?? "Title generation failed.",
          },
        }
      : {}),
    ...(thread.linkOrigin != null && isMovedThreadId(thread.id)
      ? {
          arrived: {
            from: thread.linkOrigin.label,
            fenced: linkOriginIsFenced(thread.linkOrigin),
          },
        }
      : {}),
  };
};

const nextSnoozeWakeAfter = (
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null => {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
};

/** Each visible thread's row, with its section and its place there, and when a snooze next ends. */
export const rows = (
  environmentId: EnvironmentId,
  shells: Iterable<OrchestrationV2ThreadShell>,
  nowMs: number,
  activityFor?: string,
) => {
  const now = new Date(nowMs).toISOString();
  const all = Array.from(shells);
  const requests = subagentRequests(all);
  const tags = new Map(
    all.flatMap((shell) => (shell.tags?.length ? [[shell.id, shell.tags] as const] : [])),
  );
  const sideChats = sideChatsByThread(environmentId, all, requests);
  const presented = all.map((shell) =>
    presentThreadShell(environmentId, shell, requests.get(shell.id) ?? null),
  );
  const activity: Record<string, "working" | "needsYou"> = {};
  if (activityFor) {
    for (const [index, shell] of all.entries()) {
      if (shell.workflowRun?.workflow !== activityFor || shell.archivedAt !== null) continue;
      const status = resolveThreadListRowStatus(presented[index]!);
      if (needsYou(status)) activity[shell.workflowRun.runId] = "needsYou";
      else if (WORKING.has(status)) activity[shell.workflowRun.runId] = "working";
    }
  }
  const threads = visible(presented);
  const placed = withPinnedGroups(
    threads.map((thread) => ({ thread, section: sectionOf(thread, now) })),
  );
  const inSection = (wanted: Section) =>
    placed.filter((entry) => entry.section === wanted).map((entry) => entry.thread);
  const sectionKeys = new Map([
    ...activeSortKeys(inSection("active"), storedActiveOrder, threads),
    ...pinnedKeys(inSection("pinned")),
  ]);
  const keyed = withTiesById(
    placed.map(({ thread, section }) => ({
      thread,
      section,
      orderKey: keyOf(section, thread, sectionKeys),
    })),
  );
  const groupKeys = groupOrderKeys(keyed);
  return {
    activity,
    rows: keyed.map(({ thread, section, orderKey }) =>
      rowOf(
        thread,
        section,
        groupKeys.get(thread) ?? orderKey,
        now,
        tags.get(thread.id),
        sideChats.get(thread.id),
      ),
    ),
    nextWakeAt: nextSnoozeWakeAfter(threads, nowMs),
  };
};
