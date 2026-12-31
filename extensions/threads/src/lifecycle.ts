import type { Caller } from "@unblock/contracts/caller";
import {
  CommandId,
  IsoDateTime,
  OrchestrationV2DispatchCommandResult,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import { Command } from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Drive, linkedPerson, newId, notMoved, notOwnAgent, refuse } from "./commands.ts";
import { orderKeyBetween } from "./order.ts";

type Upstream = Parameters<Drive["dispatch"]>[0];

const OnThread = Schema.Struct({ threadId: ThreadId });

const OrderKey = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) =>
    /^[0-9A-Za-z]+$/.test(value) ? true : "An orderKey is letters and digits, as clients make it.",
  ),
);

const lifecycleCommand = <Input extends { readonly threadId: ThreadId }>(
  id: string,
  options: {
    readonly title: string;
    readonly description: string;
    readonly input: Schema.Codec<Input, unknown>;
    readonly expose?: ReadonlyArray<"cli" | "agent" | "link">;
  },
) =>
  Command.make(id, {
    title: options.title,
    description: options.description,
    access: "write",
    expose: options.expose ?? ["cli", "agent"],
    acceptsLinks: true,
    input: options.input,
    output: OrchestrationV2DispatchCommandResult,
  });

const Settle = lifecycleCommand("threads.settle", {
  title: "Settle a thread",
  description:
    "Marks a thread done: it leaves threads.list for threads.list with settled true, keeping its history and worktree. Refused while it runs, has a queued message or waits on an approval or question; threads.unsettle brings it back.",
  input: OnThread,
});

const Unsettle = lifecycleCommand("threads.unsettle", {
  title: "Unsettle a thread",
  description: "Brings a settled thread back into threads.list.",
  input: OnThread,
});

const SetAutoSettle = lifecycleCommand("threads.setAutoSettle", {
  title: "Turn a thread's auto-settle on or off",
  description:
    "With enabled false, the thread never settles by itself after threads.autoSettleAfterDays days without activity; with true it does again.",
  input: Schema.Struct({ threadId: ThreadId, enabled: Schema.Boolean }),
});

const Pin = lifecycleCommand("threads.pin", {
  title: "Pin a thread",
  description:
    "Pins a thread to the top of the list, bringing it back from settled or snoozed. orderKey places it among the pinned threads; threads.reorder moves it later.",
  input: Schema.Struct({ threadId: ThreadId, orderKey: Schema.optional(OrderKey) }),
});

const Unpin = lifecycleCommand("threads.unpin", {
  title: "Unpin a thread",
  description: "Takes a thread off the pinned ones.",
  input: OnThread,
});

const Reorder = lifecycleCommand("threads.reorder", {
  title: "Move a thread in its section",
  description:
    "Places a pinned thread (section pinned), or an active or working one (section active), between the threads.sidebar rows whose orderKey is above and below; leave one out at an end. orderKey sets the key itself. A message, or a run that starts or ends, undoes an active one's place.",
  input: Schema.Struct({
    threadId: ThreadId,
    section: Schema.Literals(["pinned", "active"]),
    orderKey: Schema.optional(OrderKey),
    above: Schema.optional(Schema.String),
    below: Schema.optional(Schema.String),
  }),
});

const Snooze = lifecycleCommand("threads.snooze", {
  title: "Snooze a thread",
  description:
    "Hides a thread from the active ones until a time in the future, an ISO 8601 date and time. Refused while it has a queued message or waits on an approval; threads.unsnooze wakes it.",
  input: Schema.Struct({ threadId: ThreadId, until: IsoDateTime }),
});

const Unsnooze = lifecycleCommand("threads.unsnooze", {
  title: "Wake a snoozed thread",
  description: "Brings a snoozed thread back before its time.",
  input: OnThread,
});

const SetLimitRecovery = lifecycleCommand("threads.setLimitRecovery", {
  title: "Schedule usage-limit recovery",
  description:
    "Turns auto-resume at reset or snooze until reset on or off for a thread stopped by a usage limit.",
  input: Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    resetAt: IsoDateTime,
    autoResume: Schema.optional(Schema.Boolean),
    snooze: Schema.optional(Schema.Boolean),
  }),
});

const Rename = lifecycleCommand("threads.rename", {
  title: "Rename a thread",
  description:
    "Gives a thread a new title, which a generated title never replaces. With regenerate true and no title, an agent writes a new title from the conversation instead, which work from a link asks for only as the person at a machine linked at full access.",
  input: Schema.Struct({
    threadId: ThreadId,
    title: Schema.optional(TrimmedNonEmptyString),
    regenerate: Schema.optional(Schema.Literal(true)),
  }),
});

const Visit = lifecycleCommand("threads.visit", {
  title: "Mark a thread read",
  description:
    "Records that the person using Unblock has seen the thread as it is now, which clears its unread state. Not for agents.",
  input: OnThread,
  expose: ["cli", "link"],
});

const MarkUnread = lifecycleCommand("threads.markUnread", {
  title: "Mark a thread unread",
  description:
    "Marks the thread's last completed run as not seen yet. Not for agents, and refused for a thread with no completed run.",
  input: OnThread,
  expose: ["cli", "link"],
});

/** Read state is what a person has seen; an agent reading a thread must never clear it. */
const personOnly = (caller: Caller) =>
  ((caller.who ?? "person") === "person" && caller.thread === undefined) || linkedPerson(caller)
    ? Effect.void
    : refuse(
        "Only the person using Unblock marks a thread read or unread; an agent reading a thread leaves its unread state as it is.",
      );

export const register = Effect.fnUntraced(function* ({ mayDrive, dispatch, moves }: Drive) {
  const change = <Input extends { readonly threadId: ThreadId }>(
    command: Command.Command<Input, OrchestrationV2DispatchCommandResult>,
    rule: {
      readonly doing: string;
      /** What the thread's own agent may not do to it, in its refusal's words. */
      readonly notByOwnAgent?: string;
      readonly personOnly?: boolean;
      /** Refused while the thread moves away or after it moved. */
      readonly notWhenMoved?: boolean;
      /** Takes the thread's subagent threads along, so none of them may be moving. */
      readonly withFamily?: boolean;
    },
    upstream: (
      input: Input,
      commandId: CommandId,
      caller: Caller,
    ) => Effect.Effect<Upstream, Command.Failure>,
  ) =>
    Command.handle(command, (input, caller) =>
      Effect.gen(function* () {
        if (rule.personOnly === true) yield* personOnly(caller);
        if (rule.notByOwnAgent !== undefined) {
          yield* notOwnAgent(caller, input.threadId, rule.notByOwnAgent);
        }
        const thread = yield* mayDrive(caller, input.threadId, rule.doing);
        if (rule.notWhenMoved === true) yield* notMoved(thread, rule.doing);
        const changed = Effect.flatMap(
          upstream(input, CommandId.make(newId("command")), caller),
          dispatch,
        );
        return rule.withFamily === true
          ? yield* moves.family(input.threadId).pipe(
              Effect.flatMap((family) => moves.guard(family, changed)),
              Effect.mapError((error) =>
                error instanceof Command.Failure
                  ? error
                  : new Command.Failure({ reason: error.message }),
              ),
            )
          : yield* changed;
      }),
    );
  yield* change(
    Settle,
    { doing: "settling it", notByOwnAgent: "settle", withFamily: true },
    ({ threadId }, commandId) => Effect.succeed({ type: "thread.settle", commandId, threadId }),
  );
  yield* change(Unsettle, { doing: "unsettling it" }, ({ threadId }, commandId) =>
    Effect.succeed({ type: "thread.unsettle", commandId, threadId, reason: "user" }),
  );
  yield* change(
    SetAutoSettle,
    { doing: "changing its auto-settle", notByOwnAgent: "change auto-settle of" },
    ({ threadId, enabled }, commandId) =>
      Effect.succeed({ type: "thread.auto-settle.set", commandId, threadId, enabled }),
  );
  yield* change(
    Pin,
    { doing: "pinning it", notByOwnAgent: "pin" },
    ({ threadId, orderKey }, commandId) =>
      Effect.succeed({
        type: "thread.pin",
        commandId,
        threadId,
        ...(orderKey === undefined ? {} : { orderKey }),
      }),
  );
  yield* change(
    Unpin,
    { doing: "unpinning it", notByOwnAgent: "unpin" },
    ({ threadId }, commandId) => Effect.succeed({ type: "thread.unpin", commandId, threadId }),
  );
  yield* change(
    Reorder,
    { doing: "moving it", notByOwnAgent: "move" },
    ({ threadId, section, orderKey, above, below }, commandId) =>
      Effect.gen(function* () {
        if (orderKey === undefined && above === undefined && below === undefined)
          return yield* refuse("Say which row the thread goes below or above.");
        const now = yield* DateTime.now;
        const placed =
          orderKey ?? orderKeyBetween(section, { above, below }, DateTime.toEpochMillis(now));
        if (placed === null)
          return yield* refuse("Those rows have no place between them. Read the list again.");
        return {
          type: section === "pinned" ? "thread.pin.reorder" : "thread.active.reorder",
          commandId,
          threadId,
          orderKey: placed,
        } as const;
      }),
  );
  yield* change(
    Snooze,
    { doing: "snoozing it", notByOwnAgent: "snooze" },
    ({ threadId, until }, commandId) =>
      Effect.succeed({ type: "thread.snooze", commandId, threadId, snoozedUntil: until }),
  );
  yield* change(
    Unsnooze,
    { doing: "waking it", notByOwnAgent: "wake" },
    ({ threadId }, commandId) =>
      Effect.succeed({ type: "thread.unsnooze", commandId, threadId, reason: "user" }),
  );
  yield* change(
    SetLimitRecovery,
    {
      doing: "updating usage-limit recovery",
      notByOwnAgent: "change usage-limit recovery for",
      notWhenMoved: true,
    },
    ({ threadId, runId, resetAt, autoResume, snooze }, commandId) =>
      Effect.succeed({
        type: "thread.metadata.update",
        commandId,
        threadId,
        limitRecovery: {
          runId,
          resetAt,
          ...(autoResume === undefined ? {} : { autoResume }),
          ...(snooze === undefined ? {} : { snooze }),
        },
      }),
  );
  yield* change(
    Rename,
    { doing: "renaming it", notWhenMoved: true },
    ({ threadId, title, regenerate }, commandId, caller) =>
      title !== undefined && regenerate === undefined
        ? Effect.succeed({ type: "thread.metadata.update", commandId, threadId, title })
        : title === undefined && regenerate === true
          ? caller.origin === undefined || linkedPerson(caller)
            ? Effect.succeed({
                type: "thread.metadata.update",
                commandId,
                threadId,
                regenerateTitle: true,
              })
            : refuse(
                "Work from a link can't have a title regenerated; the owner of the machine this ran on can regenerate it.",
              )
          : refuse("Give threads.rename a title, or regenerate true to have an agent write one."),
  );
  yield* change(Visit, { doing: "marking it read", personOnly: true }, ({ threadId }, commandId) =>
    Effect.map(DateTime.now, (now) => ({
      type: "thread.visit",
      commandId,
      threadId,
      visitedAt: DateTime.formatIso(now),
    })),
  );
  yield* change(
    MarkUnread,
    { doing: "marking it unread", personOnly: true },
    ({ threadId }, commandId) =>
      Effect.succeed({ type: "thread.mark-unread", commandId, threadId }),
  );
});
