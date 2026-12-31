import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Routines } from "@unblock/extension-automations/moving";
import type { Key, Parcel, Standing } from "@unblock/extension-threads/moving";
import { Store } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterEach, expect, it } from "vite-plus/test";

import * as Engine from "../src/engine.ts";
import * as Memory from "../src/memory.ts";
import { type Bot, BotId, type Receipt } from "../src/model.ts";
import * as Moves from "../src/moves.ts";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const LAPTOP = `ed25519:${"l".repeat(43)}`;
const BOX = `ed25519:${"b".repeat(43)}`;
const RADAR = BotId.make("bot-radar");
const NOTE = "The nightly build moved to 03:00.";
const model = { instanceId: "scripted", model: "scripted-1" };
const key: Key = {
  source: LAPTOP,
  extension: "bots",
  reference: RADAR,
  moveId: "0123456789abcdef".repeat(2),
};

interface Routine {
  readonly bot: string;
  readonly isStopped: boolean;
  readonly isOff: boolean;
}

/** A machine whose disk outlives its kernel, which a power cut can stop before any one change. */
const makeMachine = (id: string, label: string) => {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-bot-moves-"));
  folders.push(dataDir);
  const collections = new Map<string, Map<string, unknown>>();
  const of = (name: string) => {
    const found = collections.get(name) ?? new Map<string, unknown>();
    collections.set(name, found);
    return found;
  };
  const chats = new Set<string>();
  const routines = new Map<string, Routine>();
  const power = { changesLeft: Number.POSITIVE_INFINITY };
  const change = <A>(make: () => A) =>
    Effect.sync(() => {
      if (power.changesLeft <= 0) throw new Error("The power went out.");
      power.changesLeft -= 1;
      return make();
    });

  const storage: Store.Storage["Service"] = {
    declare: () => Effect.void,
    get: (name, at) => Effect.sync(() => of(name).get(at)),
    put: (name, at, _version, document) => change(() => void of(name).set(at, document)),
    delete: (name, at) => change(() => void of(name).delete(at)),
    query: (name, where) =>
      Effect.sync(() =>
        [...of(name).values()].filter((document) =>
          Object.entries(where).every(
            ([field, value]) => (document as Record<string, unknown>)[field] === value,
          ),
        ),
      ),
    watch: () => Stream.die("not used"),
    getValue: () => Effect.succeed(undefined),
    setValue: () => Effect.void,
    deleteValue: () => Effect.void,
  };
  const threads: Engine.Threads = {
    exists: (threadId) => Effect.sync(() => chats.has(threadId)),
    createBotThread: () => Effect.die("not used"),
    ensureMemoryProject: ({ id: bot }) => Effect.succeed(`project-${bot}`),
    moveMemoryRoutines: () => Effect.void,
    readRecentMessages: () => Effect.succeed([]),
    sendToBot: () => Effect.die("not used"),
    recorded: () => Effect.succeed(false),
    startCodingThread: () => Effect.die("not used"),
    createRoutine: () => Effect.die("not used"),
    removeRoutine: () => Effect.void,
  };
  const all = (bot: string) => [...routines].filter(([, routine]) => routine.bot === bot);
  const kept: Routines = {
    stop: (bot) =>
      change(() =>
        all(bot.id).forEach(([at, routine]) => routines.set(at, { ...routine, isStopped: true })),
      ),
    start: (bot, isOff) =>
      Effect.sync(() => {
        for (const [at, routine] of all(bot.id)) {
          if (routine.isStopped) routines.set(at, { ...routine, isStopped: false, isOff });
        }
      }),
    pack: (bot) => Effect.sync(() => all(bot.id).map(([at]) => at)),
    take: (bot, packed) =>
      change(() => {
        const ids = packed as ReadonlyArray<string>;
        for (const at of ids) routines.set(at, { bot: bot.id, isStopped: false, isOff: false });
        return new Map(ids.map((at) => [at, at]));
      }),
    remove: (bot) =>
      change(() =>
        all(bot.id).forEach(([at, routine]) => routine.isStopped && routines.delete(at)),
      ),
  };

  const boot = Effect.gen(function* () {
    const engine = yield* Engine.make({ dataDir, threads });
    yield* engine.start;
    const moves = yield* Moves.make({
      engine,
      machine: id,
      label: Effect.succeed(label),
      threads: {
        isWorking: () => Effect.succeed(false),
        remove: (threadId) => change(() => void chats.delete(threadId)),
        removeProject: () => Effect.void,
      },
      routines: Effect.succeed(kept),
    });
    yield* moves.recover;
    return { engine, moves };
  }).pipe(Effect.provideService(Store.Storage, storage));
  return {
    chats,
    dataDir,
    routines,
    power,
    boot,
    bots: () => [...of("bots").values()] as ReadonlyArray<Bot>,
    receipts: () => [...of("receipts").values()] as ReadonlyArray<Receipt>,
    receive: (receipt: Receipt) => of("receipts").set(receipt.id, receipt),
  };
};
type Machine = ReturnType<typeof makeMachine>;

/** Radar on laptop, with a note, a chat, a routine and one message it has answered for. */
const makeRadar = Effect.fnUntraced(function* (laptop: Machine) {
  const { engine } = yield* laptop.boot;
  const bot = yield* engine.create({
    id: RADAR,
    name: "Radar",
    modelSelection: model,
    accessMode: "auto-accept-edits",
    machine: LAPTOP,
  });
  yield* Memory.writeNote(bot.memoryPath, "index.md", NOTE);
  yield* engine.setRoutine(bot.id, "automation-morning", true);
  laptop.chats.add("chat-laptop");
  laptop.routines.set("automation-morning", { bot: bot.id, isStopped: false, isOff: false });
  yield* engine.parts.saveLocked({ ...(yield* engine.find(bot.id)), threadId: "chat-laptop" });
  laptop.receive({
    id: `${bot.id}/first`,
    botId: bot.id,
    asked: "first",
    threadId: "chat-laptop",
    depth: 0,
    at: 0,
    outcome: {
      _tag: "Delivered",
      messageId: "first",
      runId: "run-1",
      delivery: "started",
      sequence: 1,
    },
  });
});

const parcelOf = (
  box: Machine,
  { folder, manifest }: { readonly folder: string; readonly manifest: Parcel["manifest"] },
): Parcel => ({
  manifest,
  writeFolder: (to) =>
    Effect.sync(() => {
      if (!NodeFS.existsSync(to)) NodeFS.cpSync(folder, to, { recursive: true });
    }),
  importChat: () =>
    Effect.sync(() => {
      box.chats.add("chat-box");
      return { threadId: "chat-box", projectId: "project-box", positionOf: (old) => old };
    }),
});

/** Takes a move from where the two records say it stands to its end, as the carrier does. */
const carry = (laptop: Machine, box: Machine) =>
  Effect.gen(function* () {
    const source = (yield* laptop.boot).moves.movable;
    const destination = (yield* box.boot).moves.movable;
    for (;;) {
      const here: Standing = yield* source.standing(key);
      const there: Standing = yield* destination.standing(key);
      if (here._tag === "Left") return;
      if (here._tag === "None") {
        if (there._tag !== "None") yield* destination.drop(key);
        return;
      }
      if (here._tag === "Sending") {
        if (there._tag === "None") {
          yield* destination.arrive(key, parcelOf(box, yield* source.contents(key)));
        }
        yield* source.confirm(key);
      } else {
        const reference = yield* destination.commit(key);
        yield* source.left(key, { machine: BOX, label: "box", reference });
      }
    }
  });
const move = (laptop: Machine, box: Machine) =>
  Effect.gen(function* () {
    const { moves } = yield* laptop.boot;
    yield* moves.movable.leave(key, { machine: BOX, label: "box" });
    yield* carry(laptop, box);
  });

/** Checks that one machine has all of Radar and the other nothing that runs, and says which. */
const homeOf = (laptop: Machine, box: Machine) => {
  const homes = [laptop, box].filter((each) =>
    each.bots().some(({ moving }) => moving === undefined),
  );
  expect(homes).toHaveLength(1);
  const home = homes[0]!;
  const other = home === laptop ? box : laptop;
  const [bot] = home.bots();
  expect(NodeFS.readFileSync(NodePath.join(bot!.memoryPath, "index.md"), "utf8")).toBe(NOTE);
  expect(home.chats).toContain(bot!.threadId);
  expect(bot!.routines).toEqual(["automation-morning"]);
  expect([...home.routines.values()]).toEqual([{ bot: bot!.id, isStopped: false, isOff: false }]);
  expect(home.receipts().map(({ id, threadId }) => [id, threadId])).toEqual([
    [`${bot!.id}/first`, bot!.threadId],
  ]);
  expect(other.bots()).toEqual([]);
  expect(other.routines.size).toBe(0);
  if (other === laptop) expect(other.chats.size).toBe(0);
  expect(NodeFS.readdirSync(other.dataDir)).toEqual([]);
  return home;
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

it.each(["laptop", "box"] as const)(
  "lives on one machine, whole, after %s loses power before any change of a move",
  async (who) => {
    const ends = new Set<string>();
    let cuts = 0;
    for (let changes = 0; ; changes++) {
      const laptop = makeMachine(LAPTOP, "laptop");
      const box = makeMachine(BOX, "box");
      await run(makeRadar(laptop));
      const { power } = who === "laptop" ? laptop : box;
      power.changesLeft = changes;
      const exit = await run(Effect.exit(move(laptop, box)));
      power.changesLeft = Number.POSITIVE_INFINITY;
      if (Exit.isFailure(exit)) {
        cuts++;
        await run(carry(laptop, box));
        await run(Effect.andThen(laptop.boot, box.boot));
      }
      ends.add(homeOf(laptop, box) === laptop ? "laptop" : "box");
      if (Exit.isSuccess(exit)) break;
    }
    expect(cuts).toBeGreaterThan(5);
    expect(ends).toContain("box");
  },
);

it("waits for a note that was being written, and takes no more once it leaves", async () => {
  const laptop = makeMachine(LAPTOP, "laptop");
  const { atLeave, late } = await run(
    Effect.gen(function* () {
      yield* makeRadar(laptop);
      const { engine, moves } = yield* laptop.boot;
      const { memoryPath } = yield* engine.find(RADAR);
      const go = yield* Deferred.make<void>();
      const writing = yield* engine
        .admitted(
          [RADAR],
          Effect.andThen(Deferred.await(go), Memory.writeNote(memoryPath, "last.md", "Last one.")),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      const leaving = yield* moves.movable
        .leave(key, { machine: BOX, label: "box" })
        .pipe(
          Effect.andThen(Memory.listNotes(memoryPath)),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(writing);
      return {
        atLeave: yield* Fiber.join(leaving),
        late: yield* Effect.flip(engine.admitted([RADAR], Effect.void)),
      };
    }),
  );
  expect(atLeave).toContain("last.md");
  expect(late.message).toContain("Radar is moving to box");
});

it("stays restored when the machine it was going to answers late", async () => {
  const laptop = makeMachine(LAPTOP, "laptop");
  const box = makeMachine(BOX, "box");
  const late = await run(
    Effect.gen(function* () {
      yield* makeRadar(laptop);
      const { moves } = yield* laptop.boot;
      const { movable } = moves;
      yield* movable.leave(key, { machine: BOX, label: "box" });
      const there = (yield* box.boot).moves.movable;
      yield* there.arrive(key, parcelOf(box, yield* movable.contents(key)));
      yield* movable.confirm(key);
      const reference = yield* there.commit(key);
      yield* moves.end(RADAR);

      const refused = [
        yield* Effect.flip(movable.left(key, { machine: BOX, label: "box", reference })),
        yield* Effect.flip(movable.confirm(key)),
      ];
      const [here, away] = [(yield* laptop.boot).engine, (yield* box.boot).engine];
      yield* here.settleCopies(yield* away.copies, { here: LAPTOP, there: BOX });
      yield* away.settleCopies(yield* here.copies, { here: BOX, there: LAPTOP });
      return refused;
    }),
  );
  expect(late).toEqual(["This move has already gone on.", "This move has already gone on."]);
  for (const each of [laptop, box]) {
    const [bot] = each.bots();
    expect(bot?.moving).toBeUndefined();
    expect(NodeFS.readFileSync(NodePath.join(bot!.memoryPath, "index.md"), "utf8")).toBe(NOTE);
    expect(each.chats).toContain(bot!.threadId);
  }
  expect(laptop.routines.get("automation-morning")).toMatchObject({ isOff: true });
});
