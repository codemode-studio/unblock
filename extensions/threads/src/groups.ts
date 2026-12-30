import * as NodeCrypto from "node:crypto";

import type { Caller } from "@unblock/contracts/caller";
import {
  CommandId,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  ThreadGroup,
  ThreadId,
  ThreadTag,
} from "@unblock/orchestration-contracts";
import * as ThreadGroups from "@unblock/orchestration/host/thread-groups";
import { Command } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, newId, notMoved, refuse, threadOf } from "./commands.ts";

export const MAX_GROUPS = 100;
export const MAX_MEMBERS = 50;
export const MAX_TAGS = 8;

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

const shown = (what: string) =>
  Schema.makeFilter((value: string) =>
    BIDI_CONTROLS.test(value)
      ? `${what} cannot hold bidirectional control characters.`
      : /[^\s\p{Cf}]/u.test(value)
        ? true
        : `${what} needs a visible character.`,
  );

const GroupId = ThreadGroup.fields.id;
const GroupName = ThreadGroup.fields.name.check(shown("A group's name"));
const TagText = ThreadTag.check(shown("A tag"));

const Group = Command.make("threads.group", {
  title: "Put a thread in a group",
  description:
    "Puts a thread in a group, or takes it out with group null. Join a group by its id from threads.list; start one with a name alone. A grouped thread lists with its group. Omit threadId for your own thread.",
  access: "write",
  expose: ["palette", "cli", "agent", "link"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    group: Schema.NullOr(
      Schema.Struct({ id: Schema.optional(GroupId), name: Schema.optional(GroupName) }),
    ),
  }),
  output: Schema.Struct({ group: Schema.NullOr(ThreadGroup) }),
});

const EditGroup = Command.make("threads.editGroup", {
  title: "Rename or dissolve a thread group",
  description:
    "Gives every thread in a group the group's new name, or with name null takes every thread out of it.",
  access: "write",
  expose: ["palette", "cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({ groupId: GroupId, name: Schema.NullOr(GroupName) }),
  output: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
});

const Tag = Command.make("threads.tag", {
  title: "Tag a thread",
  description:
    "Adds a tag to a thread, or with tagged false removes it. Tags match by exact spelling; threads.list with tag finds a tag's threads.",
  access: "write",
  expose: ["palette", "cli"],
  acceptsLinks: true,
  input: Schema.Struct({ threadId: ThreadId, tag: TagText, tagged: Schema.Boolean }),
  output: Schema.Struct({ tags: Schema.Array(Schema.String) }),
});

const groupable = (thread: OrchestrationV2AppThread) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null
    ? Effect.void
    : refuse(
        `Thread ${thread.id} is a task or a step of a run, which lists under what started it, so it takes no group.`,
      );

const sameGroup = (left: ThreadGroup | null, right: ThreadGroup | null) =>
  left?.id === right?.id && left?.name === right?.name;

export const membership = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);
  const members = (groupId: string) =>
    ThreadGroups.members(groupId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((error) => new Command.Failure({ reason: error.message })),
    );
  const groups = ThreadGroups.count.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError((error) => new Command.Failure({ reason: error.message })),
  );
  const checkJoin = Effect.fnUntraced(function* (
    caller: Caller,
    group: ThreadGroup,
    others: Effect.Success<ReturnType<typeof members>>,
  ) {
    if (others.length >= MAX_MEMBERS) {
      return yield* refuse(
        `The group "${group.name}" holds ${MAX_MEMBERS} threads, the most a group can. Take one out first, or start another group.`,
      );
    }
    if (caller.thread !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      const awake = others.filter(
        (member) =>
          !member.settled &&
          (member.snoozedUntil === null || Date.parse(member.snoozedUntil) <= now),
      );
      if (others.some((member) => !member.settled) && awake.length === 0) {
        return yield* refuse(
          `Every unsettled thread in the group "${group.name}" is snoozed, and a thread that joins it is snoozed with them. A person can put this thread there.`,
        );
      }
    }
  });
  const forCreate = Effect.fnUntraced(function* (caller: Caller, id: string) {
    const others = yield* members(id);
    const first = others[0];
    if (!first)
      return yield* refuse("This group no longer exists. Choose No group to start the thread.");
    const group = { id, name: first.name };
    yield* checkJoin(caller, group, others);
    return group;
  });
  return { members, groups, checkJoin, forCreate, withLock: Semaphore.withPermit(lock) };
});

export type Membership = Effect.Success<typeof membership>;

export const register = Effect.fnUntraced(function* (
  { mayDrive, dispatch }: Drive,
  { members, groups, checkJoin, withLock }: Membership,
) {
  const setGroup = (
    threadId: ThreadId,
    group: ThreadGroup | null,
    expectedGroup: ThreadGroup | null,
  ) =>
    dispatch({
      type: "thread.group.set",
      commandId: CommandId.make(newId("command")),
      threadId,
      group,
      expectedGroup,
    });

  /** The group `asked` names for a thread: one that exists with its other threads, or a new one. */
  const resolve = Effect.fnUntraced(function* (
    threadId: ThreadId,
    asked: { readonly id?: string | undefined; readonly name?: string | undefined },
  ) {
    if (asked.id === undefined) {
      if (asked.name === undefined) {
        return yield* refuse("Give the new group a name, or the id of a group to join.");
      }
      const group = { id: NodeCrypto.randomUUID(), name: asked.name };
      return { group, others: [] };
    }
    const others = (yield* members(asked.id)).filter((member) => member.threadId !== threadId);
    const existing = others[0];
    if (existing !== undefined) {
      if (asked.name !== undefined && asked.name !== existing.name) {
        return yield* refuse(
          `Group ${asked.id} is named "${existing.name}". Leave name out to join it, or rename the group with threads.editGroup.`,
        );
      }
      return { group: { id: asked.id, name: existing.name }, others };
    }
    if (asked.name === undefined) {
      return yield* refuse(`No thread is in group ${asked.id}. Give a name to start it.`);
    }
    return { group: { id: asked.id, name: asked.name }, others };
  });

  yield* Command.handle(Group, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const thread = yield* mayDrive(caller, threadId, "grouping it");
      yield* notMoved(thread, "grouping it");
      const current = thread.group ?? null;
      if (input.group === null) {
        if (current !== null) yield* setGroup(threadId, null, current);
        return { group: null };
      }
      yield* groupable(thread);
      const { group, others } = yield* resolve(threadId, input.group);
      if (caller.thread !== undefined && current !== null && current.id !== group.id) {
        return yield* refuse(
          `Thread ${threadId} is in the group "${current.name}" (${current.id}). Moving it to another group is the person's call; take it out with group null first.`,
        );
      }
      if (sameGroup(current, group)) return { group };
      if (others.length === 0 && (yield* groups) >= MAX_GROUPS) {
        return yield* refuse(
          `There are ${MAX_GROUPS} groups, the most Unblock keeps. Join one of them, or dissolve one with threads.editGroup.`,
        );
      }
      yield* checkJoin(caller, group, others);
      yield* setGroup(threadId, group, current);
      return { group };
    }).pipe(withLock),
  );

  yield* Command.handle(EditGroup, (input, caller) =>
    Effect.gen(function* () {
      const found = yield* members(input.groupId);
      if (found.length === 0) return yield* refuse("This group no longer exists.");
      const doing = input.name === null ? "dissolving its group" : "renaming its group";
      const changing = yield* Effect.forEach(found, ({ threadId }) =>
        mayDrive(caller, threadId, doing).pipe(
          Effect.tap((thread) => notMoved(thread, doing)),
          Effect.map((thread) => ({ threadId, current: thread.group ?? null })),
        ),
      );
      const group = input.name === null ? null : { id: input.groupId, name: input.name };
      const left: Array<ThreadId> = [];
      for (const { threadId, current } of changing) {
        if (sameGroup(current, group)) continue;
        yield* setGroup(threadId, group, current).pipe(
          Effect.catch(() => Effect.sync(() => left.push(threadId))),
        );
      }
      if (left.length > 0) {
        return yield* refuse(
          `${group === null ? "Dissolving" : "Renaming"} group ${input.groupId} changed every thread but ${left.join(", ")}, which ${group === null ? "are still in it" : "keep its old name"}. Run threads.editGroup again to finish.`,
        );
      }
      return { threadIds: changing.map(({ threadId }) => threadId) };
    }).pipe(withLock),
  );

  yield* Command.handle(Tag, (input, caller) =>
    Effect.gen(function* () {
      const thread = yield* mayDrive(caller, input.threadId, "tagging it");
      yield* notMoved(thread, "tagging it");
      const tags = thread.tags ?? [];
      if (tags.includes(input.tag) === input.tagged) return { tags };
      if (input.tagged && tags.length >= MAX_TAGS) {
        return yield* refuse(
          `Thread ${input.threadId} has ${MAX_TAGS} tags, the most a thread can have. Remove one first.`,
        );
      }
      yield* dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(newId("command")),
        threadId: input.threadId,
        tag: input.tag,
        tagged: input.tagged,
      });
      return {
        tags: input.tagged ? [...tags, input.tag] : tags.filter((tag) => tag !== input.tag),
      };
    }),
  );
});
