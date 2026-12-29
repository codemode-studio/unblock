import { expect, it } from "vite-plus/test";

import type { Bot } from "../../../extensions/bots/src/model.ts";
import type { Status } from "../../../extensions/sync/src/model.ts";
import { invoke, scripted, type ScriptedKernel } from "./scripted-kernel.ts";
import { applied, computer, link, SLOW, status, synced, until } from "./sync-kernels.ts";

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

const held = (now: Status, id: string) => now.held.find(({ key }) => key === `bots/${id}`);
const list = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ bots: Bot[] }>("bots.list", {}))).bots;

it(
  "syncs bot definitions automatically, retaining local chats and memory across updates",
  SLOW,
  async () => {
    const { pc, mac } = await synced();
    const bot = await create(pc, { dailyMemory: true });
    const key = `bots/${bot.id}`;
    const write = (kernel: ScriptedKernel, content: string) =>
      kernel.run(invoke("bots.memoryWrite", { bot: bot.id, path: "index.md", content }));
    const read = () =>
      mac.run(invoke<{ bot: Bot; index: string; notes: string[] }>("bots.get", { bot: bot.id }));
    const send = (kernel: ScriptedKernel) =>
      kernel.run(invoke<{ threadId: string }>("bots.send", { bot: bot.id, text: "Hello" }));
    await write(pc, "Only the PC remembers this");
    const original = await send(pc);
    await applied(mac, key);
    await applied(mac, `automations/${bot.routines![0]}`);
    const imported = await read();
    expect(imported.bot).toMatchObject({
      ...definition,
      id: bot.id,
      threadId: null,
      routines: bot.routines,
    });
    expect(imported.bot.machine).not.toBe(bot.machine);
    expect(imported.bot.memoryPath).not.toBe(bot.memoryPath);
    expect(imported.index).not.toContain("Only the PC");
    const snapshot = JSON.stringify(await status(mac));
    expect(snapshot).not.toContain(bot.memoryPath);
    expect(snapshot).not.toContain(original.threadId);
    expect(snapshot).not.toContain("Only the PC");
    await write(mac, "Only the Mac remembers this");
    const local = await send(mac);
    const update = {
      instructions: "Review all local changes.",
      accessMode: "auto",
      avatar: { color: "green", face: { style: "soft-matte", character: "sprout" } },
    };
    await pc.run(invoke("bots.update", { bot: bot.id, ...update }));
    await applied(mac, key, update);
    const after = await read();
    expect(after.bot).toMatchObject({
      ...update,
      threadId: local.threadId,
      memoryPath: imported.bot.memoryPath,
    });
    expect(after.index).toContain("Only the Mac");
  },
);

it(
  "holds unknown agents, name collisions and secret instructions without installing a bot",
  SLOW,
  async () => {
    const [pc, mac] = await Promise.all([computer("pc"), computer("mac")]);
    const local = await create(mac);
    const remote = await create(pc);
    await link(pc, mac, "mac", "full-access");
    await pc.run(invoke("sync.enable", { machine: "mac" }));
    const unavailable = await create(pc, {
      name: "Review",
      modelSelection: { instanceId: "missing-agent", model: "model" },
    });
    const privateBot = await create(pc, {
      name: "Ship",
      instructions: "Use token=very-private-value",
    });
    const credential = await create(pc, {
      name: "Credentials",
      modelSelection: {
        ...scripted,
        options: [{ id: "apiKey", value: "planted-model-credential" }],
      },
    });
    const localStatus = await until(
      pc,
      (now) =>
        !!held(now, privateBot.id) &&
        (!!held(now, credential.id) ||
          now.changes.some((item) => item.key === `bots/${credential.id}`)),
    );
    expect(held(localStatus, credential.id)?.reason).toContain("secret");
    expect(held(localStatus, privateBot.id)?.reason).toContain("secret");
    const remoteStatus = await until(
      mac,
      (now) => !!held(now, remote.id) && !!held(now, unavailable.id),
    );
    expect(held(remoteStatus, remote.id)?.reason).toContain("name");
    expect(held(remoteStatus, unavailable.id)?.reason).toContain("missing-agent");
    expect(JSON.stringify(remoteStatus)).not.toContain("very-private-value");
    expect(await list(mac)).toEqual([local]);
  },
);

it(
  "binds the synced daily and ordinary routines to one local bot without scheduling a second copy",
  SLOW,
  async () => {
    const { pc, mac } = await synced();
    const bot = await create(pc, { dailyMemory: true });
    const daily = bot.routines![0]!;
    const { automationId: regular } = await pc.run(
      invoke<{ automationId: string }>("bots.addRoutine", {
        bot: bot.id,
        name: "Scan",
        triggers: [{ kind: "manual" }],
        prompt: "Report changes.",
      }),
    );
    const routines = async () =>
      (
        await mac.run(
          invoke<{
            automations: {
              id: string;
              projectId: string;
              machine: string;
              nextRunAt: number | null;
            }[];
          }>("automations.list", {}),
        )
      ).automations;
    await applied(mac, `automations/${daily}`);
    await applied(mac, `automations/${regular}`);
    const instructions = "Read today's summary before running.";
    await pc.run(invoke("bots.update", { bot: bot.id, instructions }));
    await applied(mac, `bots/${bot.id}`, { instructions });
    const [imported] = await list(mac);
    expect(imported!.routines?.toSorted()).toEqual([daily, regular].toSorted());
    expect(imported!.memoryProjectId).toBeTruthy();
    expect(imported!.memoryProjectId).not.toBe(bot.memoryProjectId);
    const copies = await routines();
    expect(copies.map((each) => each.id).toSorted()).toEqual([daily, regular].toSorted());
    for (const copy of copies) {
      expect(copy).toMatchObject({
        projectId: imported!.memoryProjectId,
        machine: bot.machine,
        nextRunAt: null,
      });
    }
    await pc.run(invoke("bots.removeRoutine", { bot: bot.id, automationId: regular }));
    await until(mac, (now) =>
      now.changes.some((each) => each.key === `automations/${regular}` && each.after === undefined),
    );
    expect((await list(mac))[0]!.routines).toEqual([daily]);
    await mac.restart();
    expect((await list(mac))[0]!.routines).toEqual([daily]);
    expect((await routines()).map((item) => item.id)).toEqual([daily]);
  },
);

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
