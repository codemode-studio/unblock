import * as NodeCrypto from "node:crypto";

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
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, newId, notMoved, refuse, threadOf } from "./commands.ts";

export const MAX_GROUPS = 100;
export const MAX_TAGS = 8;

const GroupId = ThreadGroup.fields.id;
const GroupName = ThreadGroup.fields.name;

const Group = Command.make("threads.group", {
  title: "Put a thread in a group",
  description:
    "Puts a thread in a group, or takes it out with group null. Join a group by its id from threads.list; start one with a name alone. A grouped thread lists with its group. Omit threadId for your own thread.",
  access: "write",
  expose: ["palette", "cli", "agent"],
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
  expose: ["palette", "cli"],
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
  input: Schema.Struct({ threadId: ThreadId, tag: ThreadTag, tagged: Schema.Boolean }),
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

export const register = Effect.fnUntraced(function* ({ mayDrive, dispatch }: Drive) {
  const sql = yield* SqlClient.SqlClient;
  const members = (groupId: string) =>
    ThreadGroups.members(groupId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((error) => new Command.Failure({ reason: error.message })),
    );
  const groups = ThreadGroups.count.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError((error) => new Command.Failure({ reason: error.message })),
  );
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

  /** The group `asked` names for a thread now in `current`: one that exists, or a new one. */
  const resolve = Effect.fnUntraced(function* (
    threadId: ThreadId,
    asked: { readonly id?: string | undefined; readonly name?: string | undefined },
  ) {
    if (asked.id === undefined) {
      if (asked.name === undefined) {
        return yield* refuse("Give the new group a name, or the id of a group to join.");
      }
      return { group: { id: NodeCrypto.randomUUID(), name: asked.name }, isNew: true };
    }
    const existing = (yield* members(asked.id)).find((member) => member.threadId !== threadId);
    if (existing !== undefined) {
      if (asked.name !== undefined && asked.name !== existing.name) {
        return yield* refuse(
          `Group ${asked.id} is named "${existing.name}". Leave name out to join it, or rename the group with threads.editGroup.`,
        );
      }
      return { group: { id: asked.id, name: existing.name }, isNew: false };
    }
    if (asked.name === undefined) {
      return yield* refuse(`No thread is in group ${asked.id}. Give a name to start it.`);
    }
    return { group: { id: asked.id, name: asked.name }, isNew: true };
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
      const { group, isNew } = yield* resolve(threadId, input.group);
      if (caller.thread !== undefined && current !== null && current.id !== group.id) {
        return yield* refuse(
          `Thread ${threadId} is in the group "${current.name}" (${current.id}). Moving it to another group is the person's call; take it out with group null first.`,
        );
      }
      if (sameGroup(current, group)) return { group };
      if (isNew && (yield* groups) >= MAX_GROUPS) {
        return yield* refuse(
          `There are ${MAX_GROUPS} groups, the most Unblock keeps. Join one of them, or dissolve one with threads.editGroup.`,
        );
      }
      yield* setGroup(threadId, group, current);
      return { group };
    }),
  );

  yield* Command.handle(EditGroup, (input, caller) =>
    Effect.gen(function* () {
      const found = yield* members(input.groupId);
      if (found.length === 0) return yield* refuse(`No thread is in group ${input.groupId}.`);
      const doing = input.name === null ? "dissolving its group" : "renaming its group";
      const changing = yield* Effect.forEach(found, ({ threadId }) =>
        mayDrive(caller, threadId, doing).pipe(
          Effect.tap((thread) => notMoved(thread, doing)),
          Effect.map((thread) => ({ threadId, current: thread.group ?? null })),
        ),
      );
      for (const { threadId, current } of changing) {
        const group = input.name === null ? null : { id: input.groupId, name: input.name };
        if (!sameGroup(current, group)) yield* setGroup(threadId, group, current);
      }
      return { threadIds: changing.map(({ threadId }) => threadId) };
    }),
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
