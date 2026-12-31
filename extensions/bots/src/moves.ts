import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { MachineId } from "@unblock/contracts/machine";
import type { Routines } from "@unblock/extension-automations/moving";
import { Key, type Movable } from "@unblock/extension-threads/moving";
import { Collection, Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Engine from "./engine.ts";
import * as Memory from "./memory.ts";
import { Bot, BotActivity, BotId, MAX_BOTS, PairMessage, pairKeyFor, Receipt } from "./model.ts";

/** All of a bot that isn't its folder or its chat. */
const Manifest = Schema.Struct({
  /** What the machine it leaves calls itself. */
  from: Schema.String,
  bot: Bot,
  receipts: Schema.Array(Receipt),
  activities: Schema.Array(BotActivity),
  pairMessages: Schema.Array(PairMessage),
  /** The automations that run it, as their extension packed them. */
  routines: Schema.optional(Schema.Json),
});
const ManifestJson = Schema.toCodecJson(Manifest);
const encodeManifest = Schema.encodeEffect(ManifestJson);
const decodeManifest = Schema.decodeUnknownEffect(ManifestJson);

/** Where a bot went, and what it is called there. */
export const Destination = Schema.Struct({ machine: MachineId, label: Schema.String, bot: BotId });
const decodeDestination = Schema.decodeUnknownEffect(Destination);

/** A bot that lives elsewhere now. */
const Moved = Schema.Struct({
  id: Schema.String,
  key: Key,
  bot: BotId,
  name: Schema.String,
  to: Destination,
  threadId: Schema.NullOr(Schema.String),
  at: Schema.Number,
  /** The bot as it was, until its chat, files and routines are gone from here. */
  left: Schema.optional(Bot),
});
type Moved = typeof Moved.Type;
const MovedBots = Collection.make("moved", { schema: Moved, key: "id" });

/** A bot on its way in, or that came in, kept apart so that nothing lists or runs it before then. */
const Arrival = Schema.Struct({
  id: Schema.String,
  key: Key,
  botId: BotId,
  /** What came, until all of it is in place. */
  sent: Schema.optional(Manifest),
  /** The bot as it will be, once its folder and chat are here. */
  bot: Schema.optional(Bot),
  arrived: Schema.optional(Schema.Boolean),
});
type Arrival = typeof Arrival.Type;
const Arrivals = Collection.make("arrivals", { schema: Arrival, key: "id" });

const saying = Effect.mapError((error: { readonly message: string }) => error.message);
const isSame = (a: Key, b: Key) =>
  a.moveId === b.moveId && a.source === b.source && a.reference === b.reference;

/** Why nothing may start in a bot's thread, read from what is stored so it never waits for the engine. */
export const heldBy = Effect.gen(function* () {
  const bots = yield* Store.collection(Engine.Bots);
  const moved = yield* Store.collection(MovedBots);
  const arrivals = yield* Store.collection(Arrivals);
  return (reference: string, threadId: string) =>
    Effect.gen(function* () {
      const bot = Option.getOrUndefined(yield* bots.get(reference));
      const gone = (yield* moved.query()).find((each) => each.threadId === threadId);
      if (gone !== undefined) return `${gone.name} moved to ${gone.to.label}.`;
      if (bot?.threadId === threadId) {
        return bot.moving && `${bot.name} is moving to ${bot.moving.to.label}.`;
      }
      const isArriving = (yield* arrivals.query()).some(
        (each) => each.botId === reference && each.arrived !== true && each.id !== bot?.arrivedBy,
      );
      return isArriving ? "This bot is still on its way here." : undefined;
    }).pipe(Effect.orDie);
});

/** What came with a bot, under what the bot and its chat are called here. */
const itsOwn = (sent: typeof Manifest.Type, { id: moveId, botId }: Arrival, threadId: string) => {
  const was = sent.bot.id;
  const kept = (id: string) => (botId === was ? id : `${id}-${moveId.slice(0, 12)}`);
  const called = (id: BotId) => (id === was ? botId : id);
  return {
    receipts: sent.receipts.map((receipt): Receipt => ({
      ...receipt,
      id: botId + receipt.id.slice(was.length),
      botId,
      threadId,
      carried: true,
    })),
    activities: sent.activities.map((activity): BotActivity => ({
      ...activity,
      id: kept(activity.id),
      botId,
      ...(activity.peerBotId === undefined
        ? {}
        : { pairKey: pairKeyFor(botId, activity.peerBotId) }),
    })),
    pairMessages: sent.pairMessages.map((message): PairMessage => {
      const fromBotId = called(message.fromBotId);
      const toBotId = called(message.toBotId);
      return {
        ...message,
        id: kept(message.id),
        fromBotId,
        toBotId,
        pairKey: pairKeyFor(fromBotId, toBotId),
      };
    }),
  };
};

export interface Threads {
  readonly isWorking: (threadId: string) => Effect.Effect<boolean, Engine.Refused>;
  readonly remove: (threadId: string) => Effect.Effect<void, Engine.Refused>;
  readonly removeProject: (projectId: string) => Effect.Effect<void, Engine.Refused>;
}

const hasRoutines = (bot: Bot) => (bot.routines?.length ?? 0) > 0;

/** What a crash or a machine without Automations left for later. */
const settleLater = (name: string) =>
  Effect.catch((error: string) =>
    Effect.logWarning(`The move of ${name} is not cleaned up yet. ${error}`),
  );

/** A bot's own part in moving: its record on either machine says where the move stands. */
export const make = Effect.fnUntraced(function* (options: {
  readonly engine: Engine.Engine;
  readonly machine: string;
  /** What this machine calls itself. */
  readonly label: Effect.Effect<string>;
  readonly threads: Threads;
  /** What keeps the routines, unless it is off. */
  readonly routines: Effect.Effect<Routines | undefined>;
}) {
  const { machine } = options;
  const { parts } = options.engine;
  const { cache, locked } = parts;
  const movedBots = yield* Store.collection(MovedBots);
  const arrivals = yield* Store.collection(Arrivals);

  const routinesFor = (isNeeded: boolean) =>
    Effect.flatMap(options.routines, (routines) =>
      routines === undefined && isNeeded
        ? Effect.fail("This bot has routines, and Automations is off here. Turn it on first.")
        : Effect.succeed(routines),
    );
  const arrivalOf = (key: Key) =>
    Effect.map(Effect.orDie(arrivals.get(key.moveId)), (found) =>
      Option.getOrUndefined(Option.filter(found, (arrival) => isSame(arrival.key, key))),
    );
  const isHere = ({ id, botId, arrived }: Arrival) =>
    arrived === true || cache.get(botId)?.arrivedBy === id;

  const leaving = (key: Key) => {
    const bot = cache.get(key.reference);
    return bot?.moving?.moveId === key.moveId ? { ...bot, moving: bot.moving } : undefined;
  };
  const leavingAt = (key: Key, stage: NonNullable<Bot["moving"]>["stage"]) =>
    Effect.suspend(() => {
      const bot = leaving(key);
      return bot?.moving.stage === stage
        ? Effect.succeed(bot)
        : Effect.fail("This move has already gone on.");
    });

  /** Puts a bot whose move ended without arriving back to work, or keeps its routines off. */
  const release = (id: string, ended: { readonly why?: string | undefined; isOff: boolean }) =>
    Effect.gen(function* () {
      const bot = yield* locked(
        Effect.gen(function* () {
          const { moving, ...rest } = cache.get(id) ?? (yield* Effect.fail("The bot is gone."));
          if (moving === undefined) return rest;
          const at = yield* Clock.currentTimeMillis;
          return yield* parts.saveLocked({
            ...rest,
            ...(ended.why === undefined
              ? {}
              : {
                  moveFailed: {
                    why: ended.why.replaceAll(moving.to.machine, moving.to.label),
                    to: moving.to,
                    at,
                  },
                }),
          });
        }),
      );
      const routines = yield* options.routines;
      yield* routines?.start(bot, ended.isOff) ?? Effect.void;
    });

  /** Removes what is left here of a bot that moved away, its folder last. */
  const clear = Effect.fnUntraced(function* (row: Moved) {
    const { left, ...rest } = row;
    if (left === undefined) return;
    const routines = yield* options.routines;
    yield* routines?.remove(left) ?? Effect.void;
    const { threadId, memoryProjectId } = left;
    if (threadId !== null && (yield* saying(parts.threads.exists(threadId)))) {
      yield* saying(options.threads.remove(threadId));
    }
    const isFree =
      memoryProjectId == null ||
      Option.isSome(yield* Effect.option(options.threads.removeProject(memoryProjectId)));
    if (isFree) yield* saying(Memory.removeMemoryDir(NodePath.dirname(left.memoryPath)));
    yield* Effect.orDie(movedBots.put(rest));
  });
  const depart = Effect.fnUntraced(function* (row: Moved) {
    yield* locked(
      Effect.gen(function* () {
        if (cache.get(row.bot)?.moving?.moveId !== row.id) return;
        yield* Effect.orDie(parts.bots.delete(row.bot));
        cache.delete(row.bot);
      }),
    );
    yield* clear(row);
  });

  /** Makes a bot's routines here, which nothing else of its move waits for. */
  const settle = Effect.fnUntraced(function* (row: Arrival) {
    const { sent, bot: _bot, ...rest } = row;
    if (sent === undefined) return;
    const bot = cache.get(row.botId);
    if (bot !== undefined && sent.routines !== undefined) {
      const routines = yield* routinesFor(true);
      yield* saying(Memory.ensureMemoryDir(bot.memoryPath));
      const projectId =
        bot.memoryProjectId ?? (yield* saying(parts.threads.ensureMemoryProject(bot)));
      const from = sent.bot.threadId;
      const ids = yield* (
        routines?.take(
          {
            ...bot,
            projectId,
            moveId: row.id,
            ...(from === null || bot.threadId === null ? {} : { chat: { from, to: bot.threadId } }),
          },
          sent.routines,
        ) ?? Effect.succeed(new Map<string, string>())
      );
      yield* locked(
        Effect.suspend(() => {
          const latest = cache.get(bot.id);
          const own = (sent.bot.routines ?? []).flatMap((id) => ids.get(id) ?? []);
          return latest === undefined
            ? Effect.void
            : parts.saveLocked({
                ...latest,
                memoryProjectId: projectId,
                routines: [...new Set([...(latest.routines ?? []), ...own])],
              });
        }),
      );
    }
    yield* Effect.orDie(arrivals.put({ ...rest, arrived: true }));
  });

  const freeName = (name: string) => {
    if (!parts.nameConflictLocked(name)) return name;
    let next = 2;
    const numbered = () => `${name.slice(0, 75).trimEnd()} ${next}`;
    while (parts.nameConflictLocked(numbered())) next++;
    return numbered();
  };

  const movable: Movable = {
    standing: (key) =>
      Effect.gen(function* () {
        if (key.source !== machine) {
          const row = yield* arrivalOf(key);
          if (row === undefined) return { _tag: "None" };
          if (isHere(row)) return { _tag: "Arrived", reference: row.botId };
          return { _tag: row.bot === undefined ? "None" : "Incoming" };
        }
        const gone = Option.getOrUndefined(yield* Effect.orDie(movedBots.get(key.moveId)));
        if (gone !== undefined && isSame(gone.key, key)) {
          return { _tag: "Left", reference: gone.to.bot };
        }
        const stage = leaving(key)?.moving.stage;
        return {
          _tag: stage === undefined ? "None" : stage === "sending" ? "Sending" : "Confirming",
        };
      }),

    leave: (key, to) =>
      Effect.gen(function* () {
        const id = BotId.make(key.reference);
        const before = yield* saying(
          locked(Effect.flatMap(parts.requireLocked(id), parts.staying)),
        );
        for (const row of yield* Effect.orDie(arrivals.query())) {
          if (row.botId === id && isHere(row)) yield* settle(row);
        }
        const routines = yield* routinesFor(hasRoutines(before));
        const back = Effect.ignore(release(id, { isOff: false }));
        yield* (routines?.stop(before) ?? Effect.void).pipe(Effect.onError(() => back));
        yield* Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* locked(
            Effect.gen(function* () {
              const { moveFailed: _failed, ...latest } = yield* parts.requireLocked(id);
              const moving = { moveId: key.moveId, to, stage: "sending" as const, at };
              yield* parts.saveLocked({ ...latest, moving });
            }),
          ).pipe(saying);
          yield* parts.drained(id);
          const threadId = cache.get(id)?.threadId ?? null;
          if (
            threadId !== null &&
            (yield* saying(parts.threads.exists(threadId))) &&
            (yield* saying(options.threads.isWorking(threadId)))
          ) {
            yield* Effect.fail(`${before.name} is working. Stop it or wait for it, then move it.`);
          }
        }).pipe(Effect.onError(() => back));
      }).pipe(parts.changing(key.reference)),

    contents: (key) =>
      Effect.gen(function* () {
        const before = yield* leavingAt(key, "sending");
        const routines = yield* routinesFor(hasRoutines(before));
        yield* routines?.stop(before) ?? Effect.void;
        yield* parts.drained(before.id);
        const { threadId } = yield* leavingAt(key, "sending");
        const hasChat = threadId !== null && (yield* saying(parts.threads.exists(threadId)));
        const settled = hasChat
          ? yield* saying(parts.settlePass(before, threadId))
          : { ...before, threadId: null };
        if (settled === "running" || settled === "gone") {
          return yield* Effect.fail("Its memory is still being tidied. Try again in a moment.");
        }
        const { moving: _moving, moveFailed: _failed, arrivedBy: _by, ...bot } = settled;
        const receipts: Array<Receipt> = [];
        for (const receipt of yield* Effect.orDie(parts.receipts.query())) {
          if (receipt.botId !== bot.id) continue;
          if (receipt.outcome._tag === "Delivered") receipts.push(receipt);
          else {
            const messageId = receipt.id.slice(bot.id.length + 1);
            const isSent =
              receipt.threadId === threadId &&
              hasChat &&
              (yield* saying(parts.threads.recorded(threadId, messageId)));
            if (isSent) {
              const outcome = { messageId, runId: "", delivery: "queued", sequence: 0 };
              receipts.push({ ...receipt, outcome: { _tag: "Delivered", ...outcome } });
            }
          }
        }
        yield* saying(Memory.ensureMemoryDir(bot.memoryPath));
        const manifest: typeof Manifest.Type = {
          from: yield* options.label,
          bot: {
            ...bot,
            lastConsolidatedPosition: hasChat
              ? yield* saying(parts.rememberedTo(bot, threadId))
              : null,
          },
          receipts,
          activities: yield* Effect.orDie(parts.activities.query({ botId: bot.id })),
          pairMessages: (yield* Effect.orDie(parts.pairMessages.query())).filter(
            ({ fromBotId, toBotId }) => fromBotId === bot.id || toBotId === bot.id,
          ),
          ...(routines === undefined ? {} : { routines: yield* routines.pack(bot) }),
        };
        return {
          threadId: hasChat ? threadId : null,
          folder: bot.memoryPath,
          manifest: yield* saying(encodeManifest(manifest)),
        };
      }),

    confirm: (key) =>
      locked(
        Effect.flatMap(leavingAt(key, "sending"), (bot) =>
          parts.saveLocked({ ...bot, moving: { ...bot.moving, stage: "confirming" } }),
        ),
      ).pipe(Effect.asVoid),

    release: (key, from, why) =>
      Effect.andThen(leavingAt(key, from === "Sending" ? "sending" : "confirming"), () =>
        release(key.reference, { why, isOff: false }),
      ),

    left: (key, to) =>
      Effect.gen(function* () {
        const bot = yield* leavingAt(key, "confirming");
        const row: Moved = {
          id: key.moveId,
          key,
          bot: bot.id,
          name: bot.name,
          to: yield* saying(decodeDestination({ ...to, bot: to.reference })),
          threadId: bot.threadId,
          at: yield* Clock.currentTimeMillis,
          left: bot,
        };
        yield* Effect.orDie(movedBots.put(row));
        yield* depart(row).pipe(settleLater(bot.name));
      }),

    arrive: (key, parcel) =>
      Effect.gen(function* () {
        const sent = yield* saying(decodeManifest(parcel.manifest));
        yield* routinesFor(hasRoutines(sent.bot));
        const row = yield* locked(
          Effect.gen(function* () {
            const known = yield* arrivalOf(key);
            if (known !== undefined) return known;
            if (cache.size >= MAX_BOTS) {
              return yield* Effect.fail(
                `There are already ${MAX_BOTS} bots there, the most a machine keeps. Remove one first.`,
              );
            }
            const { id } = sent.bot;
            const others = yield* Effect.orDie(arrivals.query());
            const isTaken =
              cache.has(id) ||
              others.some((other) => other.botId === id && !isHere(other)) ||
              NodeFS.existsSync(NodePath.dirname(parts.memoryFor(id)));
            const botId = isTaken ? BotId.make(`bot-${key.moveId}`) : id;
            const begun: Arrival = { id: key.moveId, key, botId, sent };
            yield* Effect.orDie(arrivals.put(begun));
            return begun;
          }),
        );
        const { botId } = row;
        const memoryPath = parts.memoryFor(botId);
        const { options: chosen, ...model } = sent.bot.modelSelection;
        yield* parcel.writeFolder(memoryPath);
        const chat = yield* (
          parcel.importChat?.({
            reference: botId,
            folder: memoryPath,
            title: sent.bot.name,
            modelSelection: chosen === undefined ? model : { ...model, options: chosen },
            accessMode: sent.bot.accessMode,
          }) ?? Effect.succeed(undefined)
        );
        const read = sent.bot.lastConsolidatedPosition ?? null;
        const bot: Bot = {
          ...sent.bot,
          id: botId,
          machine,
          memoryPath,
          threadId: chat?.threadId ?? null,
          memoryProjectId: chat?.projectId ?? null,
          routines: [],
          lastConsolidatedPosition: read === null ? null : (chat?.positionOf(read) ?? null),
          lastConsolidationRunId: null,
          pendingConsolidation: null,
          arrivedBy: key.moveId,
        };
        const own = itsOwn(sent, row, chat?.threadId ?? "");
        yield* Effect.forEach(own.receipts, parts.receipts.put, { discard: true });
        yield* Effect.forEach(own.activities, parts.activities.put, { discard: true });
        yield* Effect.forEach(own.pairMessages, parts.pairMessages.put, { discard: true });
        yield* arrivals.put({ ...row, sent, bot });
      }).pipe(Effect.mapError((error) => (typeof error === "string" ? error : error.message))),

    commit: (key) =>
      Effect.gen(function* () {
        const row = yield* arrivalOf(key);
        if (row !== undefined && isHere(row)) return row.botId;
        const incoming = row?.bot;
        if (row === undefined || incoming === undefined) {
          return yield* Effect.fail("This bot has not arrived here.");
        }
        const from = { machine: key.source, label: row.sent?.from ?? key.source };
        const to = { machine, label: yield* options.label };
        yield* Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* locked(
            Effect.suspend(() =>
              parts.saveLocked({
                ...incoming,
                name: freeName(incoming.name),
                moves: [...(incoming.moves ?? []), { from, to, at }],
              }),
            ),
          );
          yield* Effect.orDie(arrivals.put({ ...row, arrived: true }));
          yield* settle(row).pipe(settleLater(incoming.name));
        }).pipe(parts.changing(row.botId));
        return row.botId;
      }),

    drop: (key) =>
      Effect.gen(function* () {
        const row = yield* arrivalOf(key);
        if (row === undefined) return;
        if (isHere(row)) return yield* Effect.fail("This bot already lives here.");
        const { sent, bot, botId } = row;
        if (sent !== undefined) {
          const own = itsOwn(sent, row, "");
          for (const { id } of own.receipts) yield* parts.receipts.delete(id);
          for (const { id } of own.activities) yield* parts.activities.delete(id);
          for (const { id } of own.pairMessages) yield* parts.pairMessages.delete(id);
        }
        if (bot?.threadId != null) yield* Effect.ignore(options.threads.remove(bot.threadId));
        if (bot?.memoryProjectId != null) {
          yield* Effect.ignore(options.threads.removeProject(bot.memoryProjectId));
        }
        yield* Memory.removeMemoryDir(NodePath.dirname(parts.memoryFor(botId)));
        yield* arrivals.delete(row.id);
      }).pipe(Effect.mapError((error) => (typeof error === "string" ? error : error.message))),
  };

  return {
    movable,
    /** Goes on with what a restart cut short, on both ends. */
    recover: Effect.gen(function* () {
      for (const row of yield* movedBots.query()) {
        if (row.left !== undefined) yield* depart(row).pipe(settleLater(row.name));
      }
      for (const row of yield* arrivals.query()) {
        if (row.sent !== undefined && isHere(row)) {
          yield* settle(row).pipe(settleLater(row.sent.bot.name));
        }
      }
      const routines = yield* options.routines;
      if (routines === undefined) return;
      for (const bot of cache.values()) {
        if (bot.moving === undefined) {
          yield* routines.start(bot, false).pipe(settleLater(bot.name));
        }
      }
    }).pipe(Effect.orDie),
    whereabouts: (id: string) =>
      Effect.gen(function* () {
        const bot = cache.get(id);
        if (bot !== undefined) {
          return { state: bot.moving === undefined ? ("here" as const) : ("moving" as const) };
        }
        const last = (yield* Effect.orDie(movedBots.query()))
          .filter((row) => row.bot === id)
          .toSorted((a, b) => a.at - b.at)
          .at(-1);
        return last === undefined
          ? { state: "gone" as const }
          : { state: "moved" as const, ...last.to };
      }),
    /**
     * Ends what a move left on the bot. One the other machine may have taken in comes back with
     * its routines off, since it may run there too.
     */
    end: (id: string) =>
      Effect.suspend(() => {
        const bot = cache.get(id);
        if (bot === undefined) return Effect.fail("There is no such bot here.");
        if (bot.moving !== undefined) {
          return release(id, { isOff: bot.moving.stage === "confirming" });
        }
        return locked(
          Effect.suspend(() => {
            const { moveFailed, ...rest } = cache.get(id) ?? bot;
            return moveFailed === undefined ? Effect.void : Effect.asVoid(parts.saveLocked(rest));
          }),
        );
      }),
  };
});
export type Moves = Effect.Success<ReturnType<typeof make>>;

/** Answers for moves from the moment the extension loads, once its bots are read. */
export const whenReady = (moves: Effect.Effect<Moves>): Movable => ({
  standing: (key) => Effect.flatMap(moves, ({ movable }) => movable.standing(key)),
  leave: (key, to) => Effect.flatMap(moves, ({ movable }) => movable.leave(key, to)),
  contents: (key) => Effect.flatMap(moves, ({ movable }) => movable.contents(key)),
  confirm: (key) => Effect.flatMap(moves, ({ movable }) => movable.confirm(key)),
  release: (key, from, why) =>
    Effect.flatMap(moves, ({ movable }) => movable.release(key, from, why)),
  left: (key, to) => Effect.flatMap(moves, ({ movable }) => movable.left(key, to)),
  arrive: (key, parcel) => Effect.flatMap(moves, ({ movable }) => movable.arrive(key, parcel)),
  commit: (key) => Effect.flatMap(moves, ({ movable }) => movable.commit(key)),
  drop: (key) => Effect.flatMap(moves, ({ movable }) => movable.drop(key)),
});
