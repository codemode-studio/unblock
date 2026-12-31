import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import type { Bot } from "../../../extensions/bots/src/model.ts";
import { invoke, scripted, type ScriptedKernel } from "./scripted-kernel.ts";
import { arrived, computer, link, set, SLOW, status, synced, until } from "./sync-kernels.ts";

const definition = {
  name: "Radar",
  avatar: { color: "purple", glyph: "R" },
  instructions: "Remember repository conventions.",
  modelSelection: scripted,
  accessMode: "auto-accept-edits",
};

const create = async (kernel: ScriptedKernel, options: object = {}) =>
  (await kernel.run(invoke<{ bot: Bot }>("bots.create", { ...definition, ...options }))).bot;

it(
  "delivering one bot message twice publishes one event for downstream triggers",
  SLOW,
  async () => {
    const pc = await computer("pc");
    const bot = await create(pc);
    const send = () =>
      pc.run(
        invoke<{ runId: string }>("bots.send", {
          bot: bot.id,
          messageId: "automation.morning.0900",
          text: "Report summary",
        }),
      );
    const first = await send();
    expect((await send()).runId).toBe(first.runId);
    const { events } = await pc.run(
      invoke<{ events: unknown[] }>("events.list", { pattern: "bot.message.sent" }),
    );
    expect(events).toHaveLength(1);
  },
);

it("a retried mention starts one turn and emits one event for the peer", SLOW, async () => {
  const pc = await computer("pc");
  const bot = await create(pc);
  const peer = await create(pc, { name: "Reporter" });
  const send = () =>
    pc.run(
      invoke<{ deliveredTo: { runId: string }[] }>("bots.send", {
        bot: bot.id,
        messageId: "automation.morning.0900",
        text: "Report summary",
        mentions: [{ kind: "bot", id: peer.id }],
      }),
    );
  const first = await send();
  expect(first.deliveredTo).toHaveLength(1);
  expect((await send()).deliveredTo).toEqual(first.deliveredTo);
  const { messages } = await pc.run(
    invoke<{ messages: unknown[] }>("bots.pairMessages", { botA: bot.id, botB: peer.id }),
  );
  expect(messages).toHaveLength(1);
  const { events } = await pc.run(
    invoke<{ events: unknown[] }>("events.list", { pattern: "bot.mentioned" }),
  );
  expect(events).toHaveLength(1);
});

const list = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ bots: Bot[] }>("bots.list", {}))).bots;

it("a bot and what runs it stay on their computer while the rest syncs", SLOW, async () => {
  const { pc, mac } = await synced();
  const bot = await create(pc, { dailyMemory: true });
  const { automation } = await pc.run(
    invoke<{ automation: { id: string } }>("automations.create", {
      name: "Report",
      projectId: (await list(pc))[0]!.memoryProjectId,
      triggers: [{ kind: "manual" }],
      accessMode: "auto-accept-edits",
      action: { kind: "command", command: "bots.send", input: { bot: bot.id, text: "Report" } },
    }),
  );
  await set(pc, "bots.defaultModel", scripted);
  await until(mac, arrived("settings/user/bots.defaultModel", scripted));
  const other = { ...scripted, model: "other-model" };
  await set(mac, "bots.defaultModel", other);
  await until(pc, arrived("settings/user/bots.defaultModel", other));

  for (const kernel of [pc, mac]) {
    const shown = JSON.stringify(await status(kernel));
    for (const id of [bot.id, bot.routines![0]!, automation.id]) expect(shown).not.toContain(id);
  }
  expect(await list(mac)).toEqual([]);
  const { automations } = await mac.run(invoke<{ automations: unknown[] }>("automations.list", {}));
  expect(automations).toEqual([]);
  expect(await list(pc)).toHaveLength(1);
});

const reorder = async (kernel: ScriptedKernel, ids: ReadonlyArray<string>) =>
  (await kernel.run(invoke<{ order: string[] }>("bots.reorder", { ids }))).order;

it("puts bots in one order on every computer, whichever each lives on", SLOW, async () => {
  const { pc, mac } = await synced();
  const [radar, scout] = [await create(pc), await create(pc, { name: "Scout" })];
  const courier = await create(mac, { name: "Courier" });

  const order = await reorder(pc, [scout.id, courier.id, radar.id]);
  expect(order).toEqual([scout.id, courier.id, radar.id]);
  await until(mac, arrived("settings/user/bots.order", order));

  const swapped = [radar.id, courier.id, scout.id];
  expect(await reorder(mac, [radar.id, scout.id])).toEqual(swapped);
  await until(pc, arrived("settings/user/bots.order", swapped));
});

it(
  "reconciles bot membership on startup after a routine was deleted through automations",
  SLOW,
  async () => {
    const pc = await computer("pc");
    const bot = await create(pc, { dailyMemory: true });
    await pc.run(invoke("automations.remove", { automationId: bot.routines![0] }));
    await pc.restart();
    expect((await list(pc))[0]!.routines).toEqual([]);
  },
);

const idOf = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ machine: string }>("machines.status", {}))).machine;

/** Gives `to` the bots of `from` under the same ids, as syncing did before bots had one computer. */
const copyBots = async (from: ScriptedKernel, to: ScriptedKernel) => {
  const [here, there] = await Promise.all([from, to].map(idOf));
  const [source, target] = [from, to].map(
    ({ home }) => new DatabaseSync(NodePath.join(home, "spaces", "default", "data.db")),
  );
  target!.exec("PRAGMA busy_timeout = 5000");
  const put = target!.prepare("INSERT INTO store_documents VALUES ('bots', 'bots', ?, ?, ?)");
  for (const { key, version, data } of source!
    .prepare("SELECT * FROM store_documents WHERE extension_id = 'bots' AND collection = 'bots'")
    .all()) {
    put.run(key!, version!, String(data).replaceAll(from.home, to.home).replaceAll(here!, there!));
  }
  source!.close();
  target!.close();
};

/** Waits until it has no more than `most` bots. */
const left = (kernel: ScriptedKernel, most: number) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      yield* client["stream.subscribe"]({ id: "bots.all", input: {} }).pipe(
        Stream.mapEffect(() => invoke<{ bots: Bot[] }>("bots.list", {})),
        Stream.filter(({ bots }) => bots.length <= most),
        Stream.runHead,
      );
    }),
  );

const note = (kernel: ScriptedKernel, bot: string, content: string) =>
  kernel.run(invoke("bots.memoryWrite", { bot, path: "index.md", content }));

const names = async (kernel: ScriptedKernel) =>
  (await list(kernel)).map(({ name }) => name).toSorted();

const index = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ index: string }>("bots.get", { bot: "Both" }))).index;

it.each(["larger", "smaller"])(
  "keeps every used copy of a bot and one unused one, when the computer with the %s id links",
  SLOW,
  async (linker) => {
    const pair = await Promise.all([computer("pc"), computer("mac")]);
    const [first] = pair;
    for (const name of ["Both", "Idle", "Larger", "Smaller"]) await create(first, { name });
    await copyBots(first, pair[1]);
    await Promise.all(pair.map((kernel) => kernel.restart()));
    const ids = await Promise.all(pair.map(idOf));
    const [smaller, larger] = ids[0]! < ids[1]! ? pair : [pair[1], pair[0]];
    await note(larger, "Both", "Kept on the larger");
    await note(smaller, "Both", "Kept on the smaller");
    await note(larger, "Larger", "Only here");
    await note(smaller, "Smaller", "Only here");

    if (linker === "larger") await link(larger, smaller, "other", "full-access");
    else await link(smaller, larger, "other", "full-access");
    await Promise.all([left(larger, 2), left(smaller, 3)]);

    expect(await names(larger)).toEqual(["Both", "Larger"]);
    expect(await names(smaller)).toEqual(["Both", "Idle", "Smaller"]);
    expect(await index(larger)).toContain("Kept on the larger");
    expect(await index(smaller)).toContain("Kept on the smaller");
  },
);
