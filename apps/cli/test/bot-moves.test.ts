import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterAll, afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { Automation } from "../../../extensions/automations/src/model.ts";
import type { Bot } from "../../../extensions/bots/src/model.ts";
import {
  endsOf,
  gatedRelay,
  invoke,
  type Kernel,
  link,
  loggedSince,
  makeGate,
  makeRoot,
  openGate,
  root,
  serve,
  SLOW,
  startKernel,
  startsOf,
  un,
  why,
} from "./linked-kernels.ts";

/** Bots live on laptop and move to box. desk links to both, and laptop has no link to box. */
let laptop: Kernel;
let box: Kernel;
let desk: Kernel;
const toLaptop = makeGate();
const toBox = makeGate();
const fromBox = makeGate();
const relays: Array<{ close: () => Promise<void> }> = [];

const model = { instanceId: "scripted", model: "scripted-model" };
const create = async (name: string, options: object = {}) => {
  const { bot } = await laptop.run(
    invoke<{ bot: Bot }>("bots.create", {
      name,
      modelSelection: model,
      accessMode: "auto-accept-edits",
      ...options,
    }),
  );
  return bot;
};
const listed = (kernel: Kernel) =>
  kernel.run(Effect.map(invoke<{ bots: ReadonlyArray<Bot> }>("bots.list"), ({ bots }) => bots));
const named = async (kernel: Kernel, name: string) =>
  (await listed(kernel)).find((bot) => bot.name === name);

/** The bot on `kernel` once `holds` accepts it, or its absence. */
const until = (kernel: Kernel, name: string, holds: (bot: Bot | undefined) => boolean) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const found = yield* client["stream.subscribe"]({ id: "bots.all", input: {} }).pipe(
        Stream.scan(
          (): ReadonlyMap<string, Bot> | undefined => undefined,
          (all, { item }) => {
            const change = item as
              | { _tag: "Snapshot"; documents: ReadonlyArray<Bot> }
              | { _tag: "Put"; document: Bot }
              | { _tag: "Deleted"; key: string };
            if (change._tag === "Snapshot") {
              return new Map(change.documents.map((bot) => [bot.id, bot]));
            }
            const next = new Map(all);
            if (change._tag === "Put") next.set(change.document.id, change.document);
            else next.delete(change.key);
            return next;
          },
        ),
        Stream.filter((all) => all !== undefined),
        Stream.map((all) => [...all.values()].find((bot) => bot.name === name)),
        Stream.filter(holds),
        Stream.runHead,
      );
      return Option.getOrThrow(found);
    }),
  );
const arrived = (name: string) => until(box, name, (bot) => bot !== undefined);

/** Sends a bot a message and answers it, giving back what its agent was asked. */
const say = (kernel: Kernel, bot: string, text: string) =>
  kernel.run(
    Effect.gen(function* () {
      const { threadId } = yield* invoke<{ threadId: string }>("bots.send", { bot, text });
      const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
        threadId,
      });
      yield* invoke("scripted.complete", { turn: turn.turn });
      yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
      return turn.text;
    }),
  );
const chatOf = async (kernel: Kernel, bot: Bot) => {
  const { items } = await kernel.run(
    invoke<{ items: ReadonlyArray<{ type: string; text: string | null }> }>("threads.read", {
      threadId: bot.threadId,
      view: "messages",
      limit: 100,
    }),
  );
  return items.filter(({ type }) => type === "user_message").map(({ text }) => text ?? "");
};
const move = (by: Kernel, bot: string) =>
  by.run(invoke<{ moveId: string }>("bots.move", { machine: "laptop", bot, to: "box" }));
/** Takes box away before laptop answers its `step` of the next move. */
const loseBoxAfter = (step: string) => {
  const before = startsOf(laptop, 0, step).length;
  toLaptop.cut = () => {
    if (startsOf(laptop, 0, step).length > before) toBox.refuse = true;
    return false;
  };
};
const bringBoxBack = () => {
  openGate(toLaptop);
  openGate(toBox);
};
const crash = (kernel: Kernel) => process.kill(kernel.pid, "SIGKILL");
const startAgain = async (kernel: Kernel) => {
  await serve(kernel);
  for (const gate of kernel === laptop ? [toLaptop, fromBox] : [toBox]) gate.target = kernel.url;
};

/** Adds a project for a new repository in `folder` of `kernel`'s home, whose remote is `remote`. */
const addProject = async (kernel: Kernel, folder: string, remote: string) => {
  const at = NodePath.join(kernel.home, folder);
  NodeFS.mkdirSync(at, { recursive: true });
  NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: at });
  NodeChildProcess.execFileSync("git", ["remote", "add", "origin", remote], { cwd: at });
  const { project } = await kernel.run(
    invoke<{ project: { id: string } }>("projects.add", { folder: at }),
  );
  return { id: project.id, folder: at };
};
const followsThreads = (kernel: Kernel) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (loggedSince(kernel, 0, "Following threads for automations").length === 0) return;
      watcher.close();
      resolve();
    };
    const watcher = NodeFS.watch(NodePath.join(kernel.home, "logs"), check);
    check();
  });

beforeAll(async () => {
  makeRoot("bot-moves-");
  [laptop, box, desk] = await Promise.all([
    startKernel("laptop"),
    startKernel("box"),
    startKernel("desk"),
  ]);
  for (const [from, to, gate] of [
    [desk, laptop, toLaptop],
    [desk, box, toBox],
    [box, laptop, fromBox],
  ] as const) {
    gate.target = to.url;
    const relay = await gatedRelay(gate);
    relays.push(relay);
    await link(from, to, "full-access", relay.url);
  }
}, SLOW.timeout);

afterEach(bringBoxBack);

afterAll(async () => {
  await Promise.all(relays.map((relay) => relay.close()));
  await Promise.all(
    [laptop, box, desk].flatMap((kernel) =>
      kernel === undefined ? [] : [un(kernel.home, ["stop"])],
    ),
  );
  NodeFS.rmSync(root, { recursive: true, force: true });
});

it("makes a bot on the linked computer its creator names", SLOW, async () => {
  const input = { name: "Lookout", modelSelection: model, accessMode: "full-access" };
  const { bot } = await desk.run(invoke<{ bot: Bot }>("bots.create", { ...input, machine: "box" }));
  expect(await named(box, "Lookout")).toMatchObject({ id: bot.id, machine: bot.machine });
  expect(await named(desk, "Lookout")).toBeUndefined();
  expect(await desk.run(why(invoke("bots.create", { ...input, machine: "studio" })))).toMatch(
    /studio/,
  );
  await box.run(invoke("bots.remove", { bot: bot.id }));
});

it("takes all of a bot along and leaves nothing of it behind", SLOW, async () => {
  const radar = await create("Radar", { dailyMemory: true });
  await say(laptop, radar.id, "Remember the nightly build");
  const { hook, daily } = await laptop.run(
    Effect.gen(function* () {
      yield* invoke("bots.memoryWrite", {
        bot: radar.id,
        path: "index.md",
        content: "The nightly build moved to 03:00.",
      });
      const { automationId } = yield* invoke<{ automationId: string }>("bots.addRoutine", {
        bot: radar.id,
        name: "Deploys",
        triggers: [{ kind: "webhook" }],
        prompt: "A deploy ended.",
      });
      const pass = yield* invoke<{ threadId: string }>("bots.consolidate", { bot: radar.id });
      const { turn } = yield* invoke<{ turn: number }>("scripted.next-turn", {
        threadId: pass.threadId,
      });
      yield* invoke("scripted.text", { turn, itemId: "filed", text: "Filed.", completed: true });
      yield* invoke("scripted.complete", { turn });
      yield* invoke("threads.wait", { threadId: pass.threadId, timeoutSeconds: 60 });
      const { automation } = yield* invoke<{ automation: { nextRunAt: number } }>(
        "automations.get",
        { automationId: radar.routines![0] },
      );
      return { hook: automationId, daily: automation.nextRunAt };
    }),
  );

  loseBoxAfter("threads.moveLeave");
  await move(desk, radar.id);
  const refused = await laptop.run(
    Effect.all([
      why(invoke("bots.send", { bot: radar.id, text: "Still there?" })),
      why(invoke("bots.update", { bot: radar.id, instructions: "Be brief." })),
      why(invoke("bots.memoryWrite", { bot: radar.id, path: "a.md", content: "Lost" })),
      why(invoke("bots.remove", { bot: radar.id })),
      why(invoke("automations.remove", { automationId: hook })),
    ]),
  );
  const sentMeanwhile = await desk.run(
    invoke("bots.enqueue", {
      machine: "laptop",
      bot: radar.id,
      messageId: "meanwhile",
      text: "Sent on the way",
    }),
  );
  bringBoxBack();
  const there = (await arrived("Radar"))!;
  await until(laptop, "Radar", (bot) => bot === undefined);
  const next = await box.run(
    invoke<{ turn: number }>("scripted.next-turn", { threadId: there.threadId }),
  );
  await box.run(invoke("scripted.complete", { turn: next.turn }));
  await box.run(invoke("threads.wait", { threadId: there.threadId, timeoutSeconds: 60 }));

  expect(refused).toEqual(refused.map(() => expect.stringMatching(/is moving to/)));
  expect(there).toMatchObject({
    id: radar.id,
    moves: [{ from: { label: "laptop" }, to: { label: "box" } }],
  });
  expect(sentMeanwhile).toEqual({ state: "waiting" });
  const [first, ...later] = await chatOf(box, there);
  expect(first).toContain("Remember the nightly build");
  expect(later.at(-1)).toContain("Sent on the way");
  const kept = await box.run(
    Effect.gen(function* () {
      const { index } = yield* invoke<{ index: string }>("bots.get", { bot: radar.id });
      const { automations } = yield* invoke<{
        automations: ReadonlyArray<{ id: string; enabled: boolean; nextRunAt: number | null }>;
      }>("automations.list");
      const pass = yield* invoke<{ threadId: string }>("bots.consolidate", { bot: radar.id });
      const { turn, text } = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
        threadId: pass.threadId,
      });
      yield* invoke("scripted.complete", { turn });
      yield* invoke("threads.wait", { threadId: pass.threadId, timeoutSeconds: 60 });
      return { index, automations, toRemember: text };
    }),
  );
  expect(kept.index).toBe("The nightly build moved to 03:00.");
  expect(kept.toRemember).toContain("review the 1 recent message");
  expect(kept.automations).toHaveLength(2);
  expect(kept.automations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: radar.routines![0], enabled: true, nextRunAt: daily }),
      expect.objectContaining({ id: hook, enabled: false }),
    ]),
  );
  expect((await named(box, "Radar"))?.routines?.toSorted()).toEqual(
    [radar.routines![0]!, hook].toSorted(),
  );
  expect(await say(box, radar.id, "Are you there?")).toContain("The nightly build moved");

  const left = await laptop.run(
    Effect.gen(function* () {
      const { automations } = yield* invoke<{ automations: ReadonlyArray<unknown> }>(
        "automations.list",
      );
      return {
        automations,
        where: yield* invoke("bots.whereabouts", { bot: radar.id }),
      };
    }),
  );
  expect(left.automations).toEqual([]);
  expect(left.where).toMatchObject({ state: "moved", bot: radar.id, label: "box" });
  expect(NodeFS.existsSync(NodePath.dirname(radar.memoryPath))).toBe(false);
});

it("keeps a routine on its repository, and off where that isn't", SLOW, async () => {
  const [vorea, other] = ["vorea", "other"].map((name) => `https://github.com/example/${name}.git`);
  const from = await addProject(laptop, "repos/vorea", vorea!);
  const missing = await addProject(laptop, "repos/other", other!);
  const to = await addProject(box, "work/checkout", vorea!);
  expect(from.id).not.toBe(to.id);
  await say(laptop, (await create("Reviewer")).id, "Hello");
  const bot = (await named(laptop, "Reviewer"))!;
  const routine = (name: string, trigger: object, projectId?: string) =>
    laptop.run(
      invoke("bots.addRoutine", {
        bot: bot.id,
        name,
        triggers: [trigger],
        prompt: "Review what finished.",
        ...(projectId === undefined ? {} : { projectId }),
      }),
    );
  await routine("Finished", { kind: "thread-finished", projectId: from.id }, from.id);
  await routine("Finished elsewhere", { kind: "thread-finished", projectId: missing.id });
  await routine("Finished notes", { kind: "thread-finished", projectId: bot.memoryProjectId });
  await routine("Item", { kind: "inbox.item", project: from.id });
  await routine("Item of its project", { kind: "inbox.item" }, missing.id);
  await routine("Event", {
    kind: "events.topic",
    topic: "bot.thread.started",
    match: { projectId: from.id },
  });
  await routine("Nightly", { kind: "schedule", timeOfDay: "03:00" }, missing.id);

  await move(desk, bot.id);
  const there = (await until(box, "Reviewer", (found) => found?.routines?.length === 7))!;
  await until(laptop, "Reviewer", (found) => found === undefined);
  const { automations } = await box.run(
    invoke<{ automations: ReadonlyArray<Automation> }>("automations.list"),
  );
  const routines = new Map(
    automations
      .filter(({ id }) => there.routines?.includes(id))
      .map((each) => [each.name, each] as const),
  );
  expect(Object.fromEntries([...routines].map(([name, { enabled }]) => [name, enabled]))).toEqual({
    Finished: true,
    "Finished elsewhere": false,
    "Finished notes": true,
    Item: true,
    "Item of its project": false,
    Event: true,
    Nightly: true,
  });
  expect(routines.get("Finished")).toMatchObject({
    projectId: to.id,
    triggers: [{ projectId: to.id }],
  });
  expect(routines.get("Finished notes")?.triggers).toMatchObject([
    { projectId: there.memoryProjectId },
  ]);
  expect(routines.get("Item")?.triggers).toMatchObject([{ project: to.id }]);
  expect(routines.get("Event")?.triggers).toMatchObject([{ match: { projectId: to.id } }]);

  await followsThreads(box);
  const asked = await box.run(
    Effect.gen(function* () {
      const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
        folder: to.folder,
        modelSelection: model,
        accessMode: "auto-accept-edits",
        workspace: { type: "folder" },
      });
      yield* invoke("threads.send", { threadId, text: "Tidy up" });
      const work = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
      yield* invoke("scripted.complete", { turn: work.turn });
      const next = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
        threadId: there.threadId,
      });
      yield* invoke("scripted.complete", { turn: next.turn });
      yield* invoke("threads.wait", { threadId: there.threadId, timeoutSeconds: 60 });
      const { runs } = yield* invoke<{ runs: ReadonlyArray<unknown> }>("automations.runs", {
        automationId: routines.get("Finished")!.id,
      });
      return { text: next.text, threadId, runs };
    }),
  );
  expect(asked.text).toContain("Review what finished.");
  expect(asked.text).toContain(asked.threadId);
  expect(asked.runs).toHaveLength(1);
});

it.each([
  ["laptop", "after it confirmed", () => endsOf(laptop, 0, "threads.moveConfirm")],
  ["box", "as it commits", () => startsOf(box, 0, "threads.moveCommit")],
] as const)("runs on one machine after %s crashes %s", SLOW, async (who, _when, reached) => {
  const name = `Crash ${who}`;
  const bot = await create(name);
  await say(laptop, bot.id, "Hello");
  const [kernel, gate] = who === "laptop" ? [laptop, toLaptop] : [box, toBox];
  const before = reached().length;
  const crashed = new Promise<void>((resolve) => {
    gate.cut = () => {
      if (!gate.refuse && reached().length > before) {
        gate.refuse = true;
        crash(kernel);
        resolve();
      }
      return gate.refuse;
    };
  });
  await move(desk, bot.id);
  await crashed;
  await startAgain(kernel);
  openGate(gate);
  await move(desk, bot.id).catch(() => undefined);
  const stayed = await until(laptop, name, (found) => found?.moving === undefined);
  const [home, other] = stayed === undefined ? [box, laptop] : [laptop, box];

  expect(await named(other, name)).toBeUndefined();
  expect(await say(home, (await named(home, name))!.id, "Are you there?")).toContain(
    "Are you there?",
  );
  if (who === "box") expect(home).toBe(box);
});

it("lets another machine finish a move whose first one lost its way", SLOW, async () => {
  const bot = await create("Relayed");
  await say(laptop, bot.id, "Hello");
  loseBoxAfter("threads.moveConfirm");
  await move(desk, bot.id);
  await until(laptop, "Relayed", (found) => found?.moving?.stage === "confirming");
  const { machine } = await box.run(invoke<{ machine: string }>("machines.status"));
  const toItself = { machine: "laptop", bot: bot.id, to: machine };
  await box.run(invoke("bots.move", toItself));
  await arrived("Relayed");
  await until(laptop, "Relayed", (found) => found === undefined);
  bringBoxBack();
  const told = await desk.run(invoke("bots.cancelMove", { machine: "laptop", bot: bot.id }));
  expect(told).toEqual({ state: "arrived", machine, bot: bot.id });
  expect((await listed(box)).filter(({ name }) => name.startsWith("Relayed"))).toHaveLength(1);
});

it("cancels at once while it is sent, and asks the other machine after", SLOW, async () => {
  const bot = await create("Undecided");
  await say(laptop, bot.id, "Hello");
  const target = { machine: "laptop", bot: bot.id };
  loseBoxAfter("threads.moveLeave");
  await move(desk, bot.id);
  const early = await desk.run(invoke("bots.cancelMove", target));
  bringBoxBack();
  expect(early).toEqual({ state: "cancelled" });
  expect(await named(laptop, "Undecided")).not.toHaveProperty("moving");

  loseBoxAfter("threads.moveConfirm");
  await move(desk, bot.id);
  await until(laptop, "Undecided", (found) => found?.moving?.stage === "confirming");
  const unanswered = await desk.run(why(invoke("bots.cancelMove", target)));
  const tooSoon = await desk.run(why(invoke("bots.restoreMove", target)));
  const { machine: boxId } = await box.run(invoke<{ machine: string }>("machines.status"));
  await desk.run(invoke("machines.unlink", { name: "box" }));
  const unlinked = await desk.run(why(invoke("bots.move", { ...target, to: boxId })));
  const { bot: restored } = await desk.run(invoke<{ bot: Bot }>("bots.restoreMove", target));

  expect(unanswered).toContain("Nothing was sent to box");
  expect(unlinked).toBe("box is no longer linked here.");
  expect(tooSoon).toContain("may have taken Undecided in");
  expect(restored.id).toBe(bot.id);
  expect(restored).not.toHaveProperty("moving");
  expect(await say(laptop, bot.id, "Back again?")).toContain("Back again?");
});
