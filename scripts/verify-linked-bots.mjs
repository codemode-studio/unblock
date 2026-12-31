import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { headlessDisplay, settledFrame, withApp } from "../apps/app/inspector.mjs";
import { SCRATCH } from "./git-isolation.ts";
import { verification } from "./verification.ts";

const here = verification("linked-bots-here");
const there = verification("linked-bots-there");
const out = join(SCRATCH, "proof", here.name);
const picture = join(import.meta.dirname, "../apps/app/fixtures/project-icons/monodrive.png");
const modelSelection = { instanceId: "scripted", model: "scripted-model" };

/** A port that stays the same when the kernel of the other machine starts again. */
const freePort = async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};
const make = async (machine, name, instructions, avatar) =>
  (
    await machine.run("bots.create", {
      name,
      instructions,
      avatar,
      modelSelection,
      accessMode: "auto-accept-edits",
    })
  ).bot;
const answer = async (turn, text, machine = there) => {
  await machine.run("scripted.text", {
    turn: turn.turn,
    itemId: turn.runId,
    text,
    completed: true,
  });
  await machine.run("scripted.complete", { turn: turn.turn });
};

function driver(call) {
  const elements = async () => (await call("tree")).tree.elements.filter((e) => !e.exiting);
  const input = (...events) => call("input", { events });
  const wait = async (params) => {
    try {
      return await call("wait", { timeout: 8, ...params });
    } catch (cause) {
      const seen = (await elements()).filter((e) => e.key || e.text);
      writeFileSync(
        join(out, "failure.txt"),
        seen.map((e) => [e.key, e.text, e.label].join(" | ")).join("\n"),
      );
      await call("snap", { path: join(out, "failure.png") });
      throw new Error("no " + JSON.stringify(params), { cause });
    }
  };
  const until = async (what, holds) => {
    for (let tries = 0; tries < 400; tries++) {
      if (await holds(await elements())) return;
      await sleep(100);
    }
    await call("snap", { path: join(out, "failure.png") });
    throw new Error(what);
  };
  return {
    elements,
    snap: (label) => call("snap", { path: join(out, label + ".png") }),
    input,
    wait,
    until,
    gone: (key) => until(key + " is still there", (seen) => !seen.some((e) => e.key === key)),
    async tap(key) {
      await wait({ key });
      await input({ type: "tap", key });
    },
    type: (text) => input({ type: "type", text, every: 0 }),
    async shot(label) {
      const tree = await settledFrame(call, (e) => e.moving && (e.text || e.key));
      writeFileSync(join(out, label + ".json"), JSON.stringify(tree));
      await call("snap", { path: join(out, label + ".png") });
      await call("clock", { mode: "wall" });
    },
  };
}

await there.verify(async () => {
  await there.run("settings.set", { id: "machines.name", value: "studio" });
  await there.run("settings.set", {
    id: "machines.listen",
    value: { enabled: true, host: "127.0.0.1", port: await freePort() },
  });
  await here.verify(async () => {
    await here.run("settings.set", { id: "machines.name", value: "macbook" });
    await here.run("threads.create", {
      folder: here.repo,
      title: "Speed up thread reads",
      modelSelection,
      accessMode: "auto-accept-edits",
    });
    const { link } = await there.run("machines.pair", { kind: "link", level: "full-access" });
    await here.run("machines.link", { link, name: "studio" });
    const own = await make(here, "Radar", "Watch the inbox.", { color: "cyan" });
    const radar = await make(there, "Radar", "Watch CI.", {
      color: "purple",
      face: { style: "dither", character: "wisp" },
    });
    const long = await make(there, "Release conductor for every channel", "Carry the notes.", {
      color: "pink",
    });
    const { automationId } = await there.run("bots.addRoutine", {
      bot: radar.id,
      name: "Nightly check",
      prompt: "How did the nightly go?",
      triggers: [{ kind: "schedule", everyMinutes: 1440 }],
    });
    const id = "studio/" + radar.id;
    const field = "composer-" + id;
    const log = join(here.home, "..", "ci.log");
    writeFileSync(log, "nightly passed\n");
    mkdirSync(out, { recursive: true });
    await using display = await headlessDisplay(here.env);
    const window = (drive) => withApp([], out, (call) => drive(driver(call)), display.env);

    await window(async ({ elements, input, wait, until, gone, tap, type, shot }) => {
      await wait({ key: id, text: "Radar (studio)" });
      await wait({ text: "Radar (macbook)" });
      await wait({ key: "studio/" + long.id });
      await shot("0-sidebar");

      await here.run("sync.enable", { machine: "studio", prefer: "here" });
      const listed = [own.id, id, "studio/" + long.id];
      const tops = async () => {
        const rows = (await elements()).filter(({ key }) => listed.includes(key));
        return Object.fromEntries(rows.map(({ key, rect }) => [key, rect[1]]));
      };
      const showsOrder = (order, what) =>
        until(what, async () => {
          const at = await tops();
          return order.every((key, i) => !i || at[order[i - 1]] < at[key]);
        });
      const row = (await elements()).find(({ key }) => key === id).rect;
      const at = { x: row[0] + 60, y: row[1] + 16 };
      const up = (await tops())[own.id] - row[1];
      await input({ type: "move", ...at }, { type: "down", ...at });
      for (let step = 1; step <= 6; step++)
        await input({ type: "move", x: at.x, y: at.y + (up * step) / 8 });
      await shot("0-dragged");
      await input({ type: "move", x: at.x, y: at.y + up }, { type: "up", x: at.x, y: at.y + up });
      await showsOrder([id, own.id, "studio/" + long.id], "the dragged bot went back");
      await shot("0-dropped");
      const saved = async (order) => {
        const { value } = await there.run("settings.get", { id: "bots.order" });
        return value.join() === order.join();
      };
      await until("the order never reached studio", () => saved([radar.id, own.id, long.id]));
      await there.run("bots.reorder", { ids: [own.id, long.id, radar.id] });
      await showsOrder([own.id, "studio/" + long.id, id], "the order of studio never showed here");
      here.passed("Bots stay where they are dragged, on both machines");

      await tap(id);
      await wait({ key: field });
      await wait({ text: "Nightly check" });
      await shot("1-page");
      await tap(field);
      await type("Is the nightly green?");
      await tap("send");
      const turn = await there.nextTurn();
      assert.match(turn.text, /Is the nightly green\?$/);
      await answer(turn, "Green since Tuesday.");
      await wait({ text: "Green since Tuesday." });
      assert.ok(!JSON.stringify(await here.run("threads.list", {})).includes(turn.threadId));
      here.passed("A bot of a linked machine shows here and answers from there");

      await tap("composer-add");
      await tap("attach");
      await input({ type: "file-dialog", paths: [picture, log] });
      await wait({ key: "attachment-1" });
      await until("the tile shows a name in place of the picture", (seen) =>
        seen.every((e) => e.text !== "monodrive.png"),
      );
      await shot("1-picture");
      await tap("attachment-preview-0");
      await wait({ key: "image-lightbox" });
      await shot("1-picture-open");
      await tap("lightbox-close");
      await gone("image-lightbox");
      await tap("attachment-preview-1");
      await wait({ key: "file-preview" });
      await wait({ text: "nightly passed" });
      await shot("1-log-open");
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await gone("file-preview");
      await tap(field);
      await type("Does this icon look right?");
      await tap("send");
      await gone("attachment-0");
      const shown = await there.nextTurn();
      assert.match(shown.text, /Does this icon look right\?$/);
      assert.deepEqual(
        shown.attachments.map(({ sha256 }) => sha256),
        [picture, log].map((path) => createHash("sha256").update(readFileSync(path)).digest("hex")),
      );
      await answer(shown, "It does.");
      await wait({ text: "It does." });
      here.passed("Files for a bot elsewhere show from here, and the bot gets them");

      await tap("bot-inspector-instructions");
      await input({ type: "key", name: "End" }, { type: "key-up", name: "End" });
      await type(" Mention flakes.");
      await tap("bot-instructions-save");
      await tap("bot-inspector-permissions");
      await tap("bot-perm-full-access");
      await until("the changes never reached studio", async () => {
        const { bot } = await there.run("bots.get", { bot: radar.id });
        return bot.accessMode === "full-access" && bot.instructions.includes("Mention flakes.");
      });
      await tap("bot-memory");
      await wait({ key: "modal-bot-memory" });
      await shot("2-memory");
      await tap("bot-memory-close");
      await gone("modal-bot-memory");
      await tap("bot-routine-" + automationId);
      await wait({ key: "routine-settings-body" });
      await shot("3-routine");
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await there.run("bots.update", { bot: radar.id, name: "Lookout" });
      await wait({ key: id, text: "Lookout" });
      await until("the name of one Radar still says its machine", (seen) =>
        seen.every((e) => e.text !== "Radar (macbook)"),
      );
      await shot("4-renamed");
      here.passed("Its instructions, permissions, routines and notes are those on its machine");

      await tap("bot-new");
      await wait({ key: "bot-create-home" });
      await tap("bot-create-name");
      await type("Shipwright");
      await tap("bot-create-home");
      await wait({ key: "bot-create-home-studio" });
      await shot("5-lives-on");
      await tap("bot-create-home-studio");
      await tap("bot-create-submit");
      await until("Shipwright was never made on studio", async () =>
        (await there.run("bots.list")).bots.some(({ name }) => name === "Shipwright"),
      );
      const names = (await here.run("bots.list")).bots.map(({ name }) => name);
      assert.ok(!names.includes("Shipwright") && !names.includes("Lookout"), names.join());
      await wait({ text: "Shipwright" });
      await shot("6-made-there");
      await tap(id);
      await wait({ key: field });
      here.passed("A new bot is made on the machine it lives on");

      await there.un("stop");
      await wait({ key: "machine-away" });
      await wait({ text: "Away" });
      await shot("7-away");
    });

    await window(async ({ snap, input, wait, until, gone, tap, type, shot }) => {
      await wait({ key: id, text: "Lookout" });
      await wait({ key: "machine-away" });
      await shot("8-away-after-restart");
      await tap(field);
      await type("And the one after?");
      await tap("composer-add");
      await tap("attach");
      await input({ type: "file-dialog", paths: [log] });
      await wait({ key: "attachment-0" });
      await tap("send");
      await gone("attachment-0");
      await tap("island-toggle");
      await wait({ text: "And the one after?" });
      await shot("9-waits");
      await here.run("settings.set", {
        id: "themes.selected",
        value: { light: "themes.unblock", dark: "themes.unblock", scheme: "light" },
      });
      await shot("9-waits-light");

      await there.un("serve", "--detach");
      const turn = await there.nextTurn();
      assert.match(turn.text, /And the one after\?$/);
      assert.deepEqual(
        turn.attachments.map(({ name }) => name),
        ["ci.log"],
      );
      await gone("machine-away");
      await answer(turn, "Green too.");
      await wait({ text: "Green too." });
      const { projection } = await there.run("threads.get", { threadId: turn.threadId });
      const sent = projection.messages.filter(
        ({ role, text }) => role === "user" && text.includes("And the one after?"),
      );
      assert.equal(sent.length, 1);
      await until("the message still waits", (seen) =>
        seen.every((e) => !e.key?.startsWith("queue-row-")),
      );
      await shot("10-delivered");
      await there.run("bots.remove", { bot: long.id });
      await gone("studio/" + long.id);
      here.passed(
        "A bot whose machine is off stays listed after a restart, and what was written to it arrives once",
      );

      await here.run("settings.set", {
        id: "themes.selected",
        value: { light: "themes.unblock", dark: "themes.unblock", scheme: "dark" },
      });
      for (const [name, triggers] of [
        ["Morning review", [{ kind: "schedule", everyMinutes: 1440 }]],
        ["Deploys", [{ kind: "webhook" }]],
      ])
        await here.run("bots.addRoutine", { bot: own.id, name, prompt: "Look.", triggers });
      const [left, arrived] = [own.id, "studio/" + own.id];
      await tap(left);
      await wait({ text: "Created routine" });
      await tap("composer-" + left);
      await type("Anything in the inbox?");
      await tap("send");
      await answer(await here.nextTurn(), "Two reviews.", here);
      await wait({ text: "Two reviews." });
      await tap("composer-" + left);
      await type("Start with the older one");
      await tap("composer-add");
      await tap("attach");
      await input({ type: "file-dialog", paths: [log] });
      await wait({ key: "attachment-0" });
      await tap("bot-options");
      await tap("bot-move");
      await wait({ key: "bot-move-studio" });
      await shot("11-move-to");
      await tap("bot-move-studio");
      await wait({ key: "bot-move-dialog-confirm" });
      await shot("12-move-asks");
      await tap("bot-move-dialog-confirm");
      await wait({ key: "bot-moving" });
      await snap("13-moving");
      await wait({ key: "composer-" + arrived, text: "Start with the older one" });
      await wait({ key: "attachment-0" });
      await wait({ text: "Two reviews." });
      await wait({ text: "Moved from" });
      await shot("14-moved");
      await tap("send");
      const followed = await there.nextTurn();
      assert.match(followed.text, /Start with the older one$/);
      assert.equal(followed.attachments.length, 1);
      await answer(followed, "On it.");
      await wait({ text: "On it." });
      await shot("15-goes-on");
      assert.ok((await here.run("bots.list")).bots.every(({ id: each }) => each !== own.id));
      const { automations } = await there.run("automations.list", {});
      const enabled = Object.fromEntries(automations.map((each) => [each.name, each.enabled]));
      assert.deepEqual([enabled["Morning review"], enabled.Deploys], [true, false]);

      const scout = await make(here, "Scout", "Watch the releases.", { color: "green" });
      const [before, after] = [scout.id, "studio/" + scout.id];
      await tap(before);
      await tap("composer-" + before);
      await type("Read the last three");
      await wait({ key: "composer-" + before, text: "Read the last three" });
      await tap("Inbox");
      await gone("composer-" + before);
      const { machine } = await here.run("machines.status", {});
      await here.run("bots.move", { machine, bot: scout.id, to: "studio" });
      await wait({ key: after });
      await gone(before);
      await tap(after);
      await wait({ key: "composer-" + after, text: "Read the last three" });
      await shot("16-draft-followed");
      here.passed("A bot moves with its chat and routines, and its page and drafts follow it");
    });
  });
});
