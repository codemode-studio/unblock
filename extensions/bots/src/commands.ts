import { type Caller, linkConnection, mayGrant, rank } from "@unblock/contracts/caller";
import { SettingState } from "@unblock/contracts/setting";
import * as Agents from "@unblock/extension-automations/agents";
import { Calls, Collection, Command, Machine, Setting, Store, Stream } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Engine from "./engine.ts";
import * as Memory from "./memory.ts";
import * as Order from "./order.ts";
import {
  AccessMode,
  Avatar,
  avatarForName,
  Bot,
  BotActivity,
  BotId,
  BotName,
  Instructions,
  Mention,
  ModelSelection,
  PairMessage,
  ThreadsOn,
} from "./model.ts";

const BotRef = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
).annotate({ description: "A bot's id or name." });

const Home = Schema.String.annotate({
  description: "A linked machine it lives on: its id or link name. Omit to create here.",
});

const everyone = ["palette", "cli", "agent"] as const;

const List = Command.make("bots.list", {
  title: "List bots",
  description: "Every bot in this space, with its avatar, thread id and memory folder.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({}),
  output: Schema.Struct({ bots: Schema.Array(Bot) }),
});

const Get = Command.make("bots.get", {
  title: "Show a bot",
  description: "One bot, its memory index and its note paths.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({ bot: BotRef }),
  output: Schema.Struct({
    bot: Bot,
    index: Schema.String,
    notes: Schema.Array(Schema.String),
  }),
});

const StartsOn = ThreadsOn.annotate({
  description:
    "Where its coding threads start: auto lets threads.place choose at full access, home is its own machine. New bots use auto.",
});
const Create = Command.make("bots.create", {
  title: "Create a bot",
  description:
    "Creates a bot with a persistent thread and local memory. `dailyMemory` schedules daily consolidation.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    name: BotName,
    avatar: Schema.optional(Avatar),
    instructions: Schema.optional(Instructions),
    modelSelection: Schema.optionalKey(ModelSelection),
    accessMode: AccessMode,
    machine: Schema.optional(Home),
    threadsOn: Schema.optionalKey(StartsOn),
    dailyMemory: Schema.optional(Schema.Boolean),
    dailyMemoryTime: Schema.optional(
      Schema.String.check(Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/)).annotate({
        description: "HH:MM 24-hour time for daily memory consolidation (default 03:00).",
      }),
    ),
  }),
  output: Schema.Struct({ bot: Bot }),
});

const Update = Command.make("bots.update", {
  title: "Change a bot",
  description: "Changes what is given and keeps the rest.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    bot: BotRef,
    name: Schema.optionalKey(BotName),
    avatar: Schema.optionalKey(Avatar),
    instructions: Schema.optionalKey(Instructions),
    modelSelection: Schema.optionalKey(ModelSelection),
    accessMode: Schema.optionalKey(AccessMode),
    threadsOn: Schema.optionalKey(StartsOn),
  }),
  output: Schema.Struct({ bot: Bot }),
});

const Remove = Command.make("bots.remove", {
  title: "Delete a bot",
  description:
    "Deletes the bot record and any routines it owns. Its editable memory files stay on disk.",
  access: "destructive",
  expose: everyone,
  input: Schema.Struct({ bot: BotRef }),
  output: Schema.Struct({ removed: Schema.Boolean }),
});

const Reorder = Command.make("bots.reorder", {
  title: "Reorder bots",
  description:
    "Puts bots in the order the sidebar lists them, on every computer this space syncs with. Takes ids, also of bots on linked machines. Those left out keep their places.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({ ids: Schema.Array(BotId).check(Schema.isMinLength(1)) }),
  output: Schema.Struct({ order: Schema.Array(BotId) }),
});

/** The most runs an hour from events that an agent may give a routine, as in automations. */
const EVENT_RUNS_PER_HOUR = 10;

const AddRoutine = Command.make("bots.addRoutine", {
  title: "Add a routine to a bot",
  description: "Creates a scheduled or event-driven automation that messages this bot.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    bot: Schema.optional(BotRef),
    name: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
    triggers: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).check(
      Schema.isMinLength(1),
    ),
    prompt: Schema.NonEmptyString,
    projectId: Schema.optional(Schema.String),
    enabled: Schema.optional(Schema.Boolean),
    missedGraceMinutes: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 * 24 * 60 })),
    ),
    eventRunsPerHour: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
        description: `Most runs events start in any hour. Default ${EVENT_RUNS_PER_HOUR}; only a person sets more.`,
      }),
    ),
  }),
  output: Schema.Struct({
    botId: BotId,
    automationId: Schema.String,
    routines: Schema.Array(Schema.String),
  }),
});

const RemoveRoutine = Command.make("bots.removeRoutine", {
  title: "Remove a bot's routine",
  description: "Deletes an automation owned by this bot.",
  access: "destructive",
  expose: everyone,
  input: Schema.Struct({
    bot: Schema.optional(BotRef),
    automationId: Schema.NonEmptyString,
  }),
  output: Schema.Struct({
    botId: BotId,
    automationId: Schema.String,
    removed: Schema.Boolean,
    routines: Schema.Array(Schema.String),
  }),
});

const Consolidate = Command.make("bots.consolidate", {
  title: "Consolidate a bot's memory",
  description:
    "Reviews messages since the last consolidation pass and prompts the bot to file durable notes into its memory folder.",
  access: "write",
  expose: ["cli", "agent"],
  acceptsAutomations: true,
  input: Schema.Struct({
    bot: Schema.optional(BotRef),
    force: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    botId: BotId,
    consolidated: Schema.Boolean,
    reason: Schema.NullOr(Schema.String),
    messageCount: Schema.Int,
    threadId: Schema.NullOr(Schema.String),
    runId: Schema.NullOr(Schema.String),
  }),
});

/** A message to a bot as its sender writes it. */
export const Message = {
  text: Schema.String,
  attachments: Schema.optional(
    Schema.Array(Schema.String)
      .check(Schema.isMaxLength(100))
      .annotate({ description: "Ids threads.attachmentFinish gave a person." }),
  ),
  mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  mentions: Schema.optional(Schema.Array(Mention).check(Schema.isMaxLength(20))),
};
export const MessageId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/));

/** What sending a message to a bot answers. */
export const Sent = Schema.Struct({
  botId: BotId,
  threadId: Schema.String,
  messageId: Schema.String,
  runId: Schema.String,
  delivery: Schema.String,
  sequence: Schema.Number,
  depth: Schema.Int,
  deliveredTo: Schema.optional(
    Schema.Array(
      Schema.Struct({
        botId: BotId,
        threadId: Schema.String,
        runId: Schema.String,
      }),
    ),
  ),
});

const Send = Command.make("bots.send", {
  title: "Message a bot",
  description:
    "Sends a message to a bot's persistent thread with its instructions, memory index and optional @bot, @thread or @routine mentions. Bot-to-bot chains stop at depth 3.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    bot: BotRef,
    ...Message,
    messageId: Schema.optional(MessageId),
    data: Schema.optional(Schema.Json),
  }),
  output: Sent,
});

const Activity = Command.make("bots.activity", {
  title: "List a bot's activity",
  description: "Recent peer bot messages and routine creations for a bot.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    bot: BotRef,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({
    botId: BotId,
    activities: Schema.Array(BotActivity),
  }),
});

const PairChat = Command.make("bots.pairMessages", {
  title: "Read a bot-to-bot conversation",
  description: "Transcript of direct messages exchanged between two bots.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    botA: BotRef,
    botB: BotRef,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({
    pairKey: Schema.String,
    botA: Schema.Struct({ id: BotId, name: BotName, avatar: Avatar }),
    botB: Schema.Struct({ id: BotId, name: BotName, avatar: Avatar }),
    messages: Schema.Array(PairMessage),
  }),
});

const StartThread = Command.make("bots.startThread", {
  title: "Start a coding thread for a bot",
  description:
    "Starts an ordinary coding thread in a project on behalf of a bot, capped at the bot's and caller's access level.",
  access: "write",
  expose: ["cli", "agent"],
  acceptsAutomations: true,
  input: Schema.Struct({
    bot: Schema.optional(BotRef),
    projectId: Schema.String,
    title: Schema.optional(Schema.NonEmptyString),
    modelSelection: Schema.optional(ModelSelection),
    accessMode: Schema.optional(AccessMode),
    workspace: Schema.optional(Schema.Literals(["worktree", "folder"])),
    text: Schema.optional(Schema.NonEmptyString),
    requestId: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[\w.:-]{1,100}$/)).annotate({
        description: "Repeat it after a lost answer to get the same thread.",
      }),
    ),
  }),
  output: Schema.Struct({
    botId: BotId,
    threadId: Schema.String,
    runId: Schema.NullOr(Schema.String),
    machine: Schema.optional(
      Schema.String.annotate({ description: "The linked machine the thread is on, if not here." }),
    ),
  }),
});

const MemoryRead = Command.make("bots.memoryRead", {
  title: "Read a bot's memory",
  description: "Lists a bot's memory notes and index, or reads one note by relative path.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    bot: Schema.optional(BotRef),
    path: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({
    botId: BotId,
    notes: Schema.Array(Schema.String),
    path: Schema.NullOr(Schema.String),
    content: Schema.String,
  }),
});

const MemoryWrite = Command.make("bots.memoryWrite", {
  title: "Write a bot's memory note",
  description:
    "Writes or deletes a plain-text note inside a bot's memory folder. A bot thread can edit only its own memory.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({
    bot: Schema.optional(BotRef),
    path: Schema.NonEmptyString,
    content: Schema.optional(Schema.String),
    delete: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    botId: BotId,
    path: Schema.String,
    deleted: Schema.Boolean,
  }),
});

const All = Stream.make("bots.all", {
  title: "Bots",
  description: "Every bot in this space: a snapshot, then each change.",
  input: Schema.Struct({}),
  item: Collection.Change(Bot),
  access: "read",
});

const ActivityStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    botId: BotId,
    activities: Schema.Array(BotActivity),
  }),
  Schema.Struct({
    kind: Schema.Literal("activity"),
    activity: BotActivity,
  }),
]);

const ActivityStream = Stream.make("bots.activityStream", {
  title: "Bot activity",
  description: "Live bot-to-bot messages and routine creations for a bot.",
  input: Schema.Struct({
    bot: BotRef,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  item: ActivityStreamItem,
  access: "read",
});

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));

/** The person at a machine linked at full access, whose calls arrive as an agent's. */
const linkedPerson = (caller: Caller) => linkConnection(caller) && caller.level === "full-access";

const fromPerson = (caller: Caller) =>
  linkedPerson(caller) ||
  (caller.thread === undefined &&
    (caller.extension === "bots" || (caller.who ?? "person") === "person"));
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const within = (caller: Caller, mode: AccessMode, doing: string) =>
  mayGrant(caller, mode)
    ? Effect.void
    : refuse(`${doing} works at ${mode}, which needs that level; this caller has ${caller.level}.`);

const resolveBot = (
  ready: Engine.Engine,
  ref: string | undefined,
  caller: Caller,
): Effect.Effect<Bot, Command.Failure> =>
  Effect.gen(function* () {
    if (ref !== undefined) return yield* ready.find(ref).pipe(Effect.mapError(explain));
    const own = yield* ready.findByThread(caller.thread);
    if (own !== undefined) return own;
    return yield* refuse("Specify bot (its id or name), or call from a bot's own thread.");
  });

/** A thread's agent changes only the bot whose thread it is; a person or their agent is not held to it. */
const ownBotOnly = (ready: Engine.Engine, caller: Caller, bot: Bot, refusal: string) =>
  caller.thread === undefined
    ? Effect.void
    : Effect.flatMap(ready.findByThread(caller.thread), (callerBot) =>
        callerBot?.id === bot.id ? Effect.void : refuse(refusal),
      );

const notItsThread = (doing: string, bot: Bot) =>
  `A thread's agent can ${doing} only the bot whose thread it is, not ${bot.name}.`;

export const register = Effect.fnUntraced(function* (options: {
  readonly engine: Deferred.Deferred<Engine.Engine>;
  readonly machine: string;
  readonly links: Machine.Links["Service"];
}) {
  const engine = Deferred.await(options.engine);
  const settings = yield* Setting.Settings;
  const calls = yield* Calls.Calls;
  const checkAgent = yield* Agents.checker;
  const reordering = yield* Semaphore.make(1);
  const defaultModel = (caller: Caller) =>
    Effect.gen(function* () {
      const value =
        (yield* settings.read("bots.defaultModel")) ??
        (yield* calls
          .run(
            "settings.get",
            { id: "threads.defaultModel" },
            { who: "bot", level: "read-only", for: caller },
          )
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(SettingState)))).value;
      if (!value) return yield* refuse("Choose a model for this bot or set a default in Settings.");
      return yield* Schema.decodeUnknownEffect(ModelSelection)(value);
    }).pipe(
      Effect.mapError((error) => (error instanceof Command.Failure ? error : explain(error))),
    );

  yield* Command.handle(List, () =>
    Effect.map(
      Effect.flatMap(engine, (ready) => ready.list),
      (bots) => ({ bots }),
    ),
  );

  yield* Command.handle(Get, ({ bot }) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const found = yield* ready.find(bot).pipe(Effect.mapError(explain));
      const [index, notes] = yield* Effect.all([
        Memory.readIndex(found.memoryPath),
        Memory.listNotes(found.memoryPath),
      ]).pipe(Effect.mapError(explain));
      return { bot: found, index, notes };
    }),
  );

  yield* Command.handle(Create, ({ machine, ...input }, caller) =>
    Effect.gen(function* () {
      yield* within(caller, input.accessMode, "This bot");
      if (machine !== undefined && machine !== options.machine) {
        return yield* options.links
          .call(machine, { command: Create.id, input, caller })
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Create.output)),
            Effect.mapError(explain),
          );
      }
      if (input.dailyMemory === true && rank(input.accessMode) < rank("auto-accept-edits")) {
        return yield* refuse(
          `dailyMemory requires accessMode auto-accept-edits or higher so the daily consolidation routine can run bots.consolidate; this bot has ${input.accessMode}.`,
        );
      }
      const modelSelection = input.modelSelection ?? (yield* defaultModel(caller));
      yield* checkAgent(modelSelection);
      const ready = yield* engine;
      let bot = yield* ready
        .create({
          name: input.name,
          avatar: { ...avatarForName(input.name), ...input.avatar },
          instructions: input.instructions,
          modelSelection,
          accessMode: input.accessMode,
          threadsOn: input.threadsOn ?? "auto",
          machine: options.machine,
        })
        .pipe(Effect.mapError(explain));
      if (input.dailyMemory === true) {
        yield* ready
          .addRoutine({
            botId: bot.id,
            name: `${bot.name} — daily memory`,
            triggers: [{ kind: "schedule", timeOfDay: input.dailyMemoryTime ?? "03:00" }],
            command: "bots.consolidate",
            enabled: true,
          })
          .pipe(
            Effect.catch((error) =>
              ready.remove(bot.id, { removeMemoryProject: true, removeMemoryDir: true }).pipe(
                Effect.matchEffect({
                  onSuccess: () => Effect.fail(explain(error)),
                  onFailure: (rollbackError) =>
                    refuse(
                      `${error.message} (rollback of bot ${bot.id} also failed: ${rollbackError.message})`,
                    ),
                }),
              ),
            ),
          );
        bot = yield* ready.find(bot.id).pipe(Effect.mapError(explain));
      }
      return { bot };
    }),
  );

  yield* Command.handle(Update, ({ bot: ref, ...change }, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const before = yield* ready.find(ref).pipe(Effect.mapError(explain));
      yield* within(caller, before.accessMode, `Changing ${before.name}, which`);
      yield* ownBotOnly(ready, caller, before, notItsThread("change", before));
      if (change.accessMode !== undefined) {
        yield* within(caller, change.accessMode, "The change");
      }
      yield* checkAgent(change.modelSelection);
      const { face } = before.avatar;
      const avatar = change.avatar && { ...(face && { face }), ...change.avatar };
      const bot = yield* ready
        .update(before.id, { ...change, avatar })
        .pipe(Effect.mapError(explain));
      return { bot };
    }),
  );

  yield* Command.handle(Reorder, ({ ids }) =>
    reordering.withPermit(
      Effect.gen(function* () {
        const order = Order.place(yield* Setting.get(Order.BotOrder), ids);
        yield* Setting.set(Order.BotOrder.id, order, "space");
        return { order };
      }).pipe(Effect.mapError(({ message }) => new Command.Failure({ reason: message }))),
    ),
  );

  yield* Command.handle(Remove, ({ bot: ref }, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const before = yield* ready.find(ref).pipe(Effect.mapError(explain));
      yield* within(caller, before.accessMode, `Deleting ${before.name}, which`);
      yield* ownBotOnly(ready, caller, before, notItsThread("delete", before));
      yield* ready.remove(before.id).pipe(Effect.mapError(explain));
      return { removed: true };
    }),
  );

  yield* Command.handle(AddRoutine, (input, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const bot = yield* resolveBot(ready, input.bot, caller);
      yield* within(caller, bot.accessMode, `Adding a routine to ${bot.name}, which`);
      yield* ownBotOnly(ready, caller, bot, notItsThread("add routines to", bot));
      if (
        caller.who === "agent" &&
        !linkedPerson(caller) &&
        (input.eventRunsPerHour ?? 0) > EVENT_RUNS_PER_HOUR
      ) {
        return yield* refuse(
          `Only a person lets events start more than ${EVENT_RUNS_PER_HOUR} runs an hour.`,
        );
      }
      return yield* ready
        .addRoutine({
          botId: bot.id,
          name: input.name,
          triggers: input.triggers,
          prompt: input.prompt,
          projectId: input.projectId,
          enabled: input.enabled,
          missedGraceMinutes: input.missedGraceMinutes,
          eventRunsPerHour: input.eventRunsPerHour,
        })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(RemoveRoutine, (input, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const bot = yield* resolveBot(ready, input.bot, caller);
      yield* within(caller, bot.accessMode, `Removing a routine from ${bot.name}, which`);
      yield* ownBotOnly(ready, caller, bot, notItsThread("remove routines from", bot));
      return yield* ready.removeRoutine(bot.id, input.automationId).pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(Consolidate, (input, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const bot = yield* resolveBot(ready, input.bot, caller);
      yield* within(caller, bot.accessMode, `Consolidating ${bot.name}'s memory, which`);
      yield* ownBotOnly(
        ready,
        caller,
        bot,
        `A thread's agent can consolidate only its own bot's memory, not ${bot.name}'s.`,
      );
      return yield* ready
        .consolidate({ botId: bot.id, force: input.force })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(Send, (input, caller) =>
    Effect.gen(function* () {
      const attachments = input.attachments ?? [];
      if (input.text === "" && attachments.length === 0) {
        return yield* refuse("Write a message or attach a file.");
      }
      if (attachments.length > 0 && !fromPerson(caller)) {
        return yield* refuse("Only a person attaches files. Give the file's path in the text.");
      }
      const ready = yield* engine;
      const target = yield* ready.find(input.bot).pipe(Effect.mapError(explain));
      yield* within(caller, target.accessMode, `Messaging ${target.name}, which`);
      for (const mention of input.mentions ?? []) {
        if (mention.kind === "bot") {
          const tagged = yield* Effect.result(ready.find(mention.id));
          if (tagged._tag === "Success") {
            const { name, accessMode } = tagged.success;
            yield* within(caller, accessMode, `Mentioning ${name}, which`);
          } else if (!(yield* ready.hasTaken(target.id, input.messageId))) {
            return yield* Effect.fail(explain(tagged.failure));
          }
        }
      }
      return yield* ready
        .send({
          target: target.id,
          text: input.text,
          mode: input.mode,
          messageId: input.messageId,
          ...(attachments.length === 0 ? {} : { files: { ids: attachments, from: caller } }),
          data: input.data,
          mentions: input.mentions,
          callerThread: caller.thread,
        })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(Activity, ({ bot, limit }) =>
    Effect.flatMap(engine, (ready) =>
      ready.listActivity(bot, limit).pipe(Effect.mapError(explain)),
    ),
  );

  yield* Command.handle(PairChat, ({ botA, botB, limit }) =>
    Effect.flatMap(engine, (ready) =>
      ready.listPairMessages(botA, botB, limit).pipe(Effect.mapError(explain)),
    ),
  );

  yield* Command.handle(StartThread, (input, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const bot = yield* resolveBot(ready, input.bot, caller);
      yield* ownBotOnly(ready, caller, bot, notItsThread("start a coding thread for", bot));
      const accessMode = input.accessMode ?? bot.accessMode;
      yield* within(caller, accessMode, "Starting this thread");
      if (rank(accessMode) > rank(bot.accessMode)) {
        return yield* refuse(
          `${bot.name} works at ${bot.accessMode} and cannot start a thread at ${accessMode}.`,
        );
      }
      const started = yield* ready
        .startThread({
          bot,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          accessMode,
          workspace: input.workspace,
          text: input.text,
          startedBy: caller.thread,
          requestId: input.requestId,
          mayLeave: (yield* Machine.refusalOf(caller)) === undefined,
        })
        .pipe(Effect.mapError(explain));
      return { botId: bot.id, ...started };
    }),
  );

  yield* Command.handle(MemoryRead, (input, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const bot = yield* resolveBot(ready, input.bot, caller);
      const notes = yield* Memory.listNotes(bot.memoryPath).pipe(Effect.mapError(explain));
      if (input.path !== undefined) {
        const content = yield* Memory.readNote(bot.memoryPath, input.path).pipe(
          Effect.mapError(explain),
        );
        return { botId: bot.id, notes, path: input.path, content };
      }
      const content = yield* Memory.readIndex(bot.memoryPath).pipe(Effect.mapError(explain));
      return { botId: bot.id, notes, path: null, content };
    }),
  );

  yield* Command.handle(MemoryWrite, (input, caller) =>
    Effect.gen(function* () {
      const ready = yield* engine;
      const bot = yield* resolveBot(ready, input.bot, caller);
      yield* within(caller, bot.accessMode, `Editing ${bot.name}'s memory, which`);
      yield* ownBotOnly(
        ready,
        caller,
        bot,
        `A thread's agent can edit only its own bot's memory, not ${bot.name}'s.`,
      );
      const admitted = <A, E extends { readonly message: string }>(change: Effect.Effect<A, E>) =>
        ready.admitted([bot.id], change).pipe(Effect.mapError(explain));
      if (input.delete === true) {
        const deleted = yield* admitted(Memory.deleteNote(bot.memoryPath, input.path));
        return { botId: bot.id, path: input.path, deleted };
      }
      if (input.content === undefined) {
        return yield* refuse("content is required unless delete is true.");
      }
      yield* admitted(Memory.writeNote(bot.memoryPath, input.path, input.content));
      return { botId: bot.id, path: input.path, deleted: false };
    }),
  );

  yield* Stream.handle(All, (_input, { after }) =>
    EffectStream.unwrap(
      Effect.gen(function* () {
        yield* engine;
        const stored = yield* Store.collection(Engine.Bots);
        return stored.watch(after === undefined ? {} : { after });
      }),
    ),
  );

  yield* Stream.handle(ActivityStream, (input) =>
    EffectStream.unwrap(
      Effect.gen(function* () {
        const ready = yield* engine;
        const subscription = yield* ready.subscribeActivity;
        const initial = yield* ready.listActivity(input.bot, input.limit);
        let seq = 1;
        const snapshot = EffectStream.succeed({
          sequence: seq,
          item: {
            kind: "snapshot" as const,
            botId: initial.botId,
            activities: initial.activities,
          },
        });
        const seen = new Set(initial.activities.map((a) => a.id));
        const live = EffectStream.fromSubscription(subscription).pipe(
          EffectStream.filter((act) => act.botId === initial.botId && !seen.has(act.id)),
          EffectStream.map((activity) => ({
            sequence: ++seq,
            item: {
              kind: "activity" as const,
              activity,
            },
          })),
        );
        return EffectStream.concat(snapshot, live);
      }),
    ),
  );
});
