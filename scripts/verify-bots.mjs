import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LONG = "Release train conductor for every platform and channel";
const LIGHT = { light: "themes.unblock", dark: "themes.unblock", scheme: "light" };

/** Writes to a bot from its page with files, mentions and skills, as a person does. */
export async function checkBots(tools) {
  const {
    run,
    nextTurn,
    finish,
    passed,
    modelSelection,
    home,
    display,
    wait,
    gone,
    tap,
    input,
    capture,
  } = tools;
  /** The window at this size, where sway is there to give it one. */
  const resize = (width, height) => {
    if (!display.SWAYSOCK) return;
    const size = `[app_id=".*"] floating enable, resize set ${width} ${height}`;
    execFileSync("swaymsg", ["-s", display.SWAYSOCK, size]);
  };
  const make = async (name, instructions, color) =>
    (
      await run("bots.create", {
        name,
        instructions,
        avatar: { color },
        modelSelection,
        accessMode: "auto-accept-edits",
      })
    ).bot;
  const radar = await make("Radar", "Watch CI and say what broke.", "cyan");
  const long = await make(LONG, "Keep every channel moving.", "purple");
  const field = "composer-" + radar.id;
  const type = (text) => input({ type: "type", text, every: 0 });
  const key = (name) => input({ type: "key", name }, { type: "key-up", name });
  const files = join(home, "../files");
  mkdirSync(files, { recursive: true });
  const named = [
    "ci.log",
    "coverage.json",
    "reconcile-local-changes-with-remote-ones-after-a-long-sleep.txt",
  ].map((name) => join(files, name));
  const many = Array.from({ length: 8 }, (_, at) => join(files, `shard-${at + 1}.log`));
  for (const path of [...named, ...many]) writeFileSync(path, "{}\n");
  const add = async (item) => {
    await tap("composer-add");
    await wait({ key: "composer-add-menu" });
    await tap(item);
  };
  const attach = async (paths) => {
    await add("attach");
    await input({ type: "file-dialog", paths });
    await wait({ key: "attachment-" + (paths.length - 1) });
  };

  await tap(radar.id);
  await wait({ key: field });
  await capture("bot-idle");
  await tap("composer-add");
  await wait({ key: "composer-add-menu" });
  await capture("bot-add-menu");
  await key("Escape");
  await gone("composer-add-menu");

  await tap(field);
  await type("Compare with @Courier");
  await wait({ key: "references", text: "Courier" });
  await capture("bot-mention");
  await key("Enter");
  await gone("references");
  await attach(named.slice(0, 1));
  await capture("bot-file");
  await tap("send");
  const first = await nextTurn();
  assert.deepEqual(
    first.attachments.map(({ name }) => name),
    ["ci.log"],
  );
  assert.match(first.text, /Compare with \[Courier\]\(unblock:\/\/bot\//);
  await gone("attachment-0");
  await wait({ key: "interrupt" });
  await capture("bot-working");
  passed("A bot gets the file and the mention its person sent, and can be stopped");
  const forwarded = await nextTurn();
  assert.notEqual(forwarded.threadId, first.threadId);
  await finish(forwarded, "forwarded", "Noted.");

  await tap(field);
  await type("And the nightly?");
  await capture("bot-steer");
  await finish(first, "answer", "The nightly passed. One flaky case is left.");
  await wait({ text: "The nightly passed." });
  await capture("bot-answered");
  await tap("send");
  const second = await nextTurn(first.threadId);
  assert.match(second.text, /And the nightly\?/);
  await finish(second, "second", "It passed too.");

  await tap("bot-inspector-model");
  await capture("bot-model");
  await key("Escape");
  await tap("right-panel");
  await gone("bot-inspector");
  await capture("bot-panel-closed");
  await tap(long.id);
  await wait({ key: "composer-" + long.id });
  resize(820, 640);
  await capture("bot-narrow-idle");
  await tap("composer-" + long.id);
  await type(
    "Every release so far went out late because the notes were written last. ".repeat(12).trim(),
  );
  await attach([...named, ...many]);
  await capture("bot-narrow");
  await run("settings.set", { id: "themes.selected", value: LIGHT });
  await capture("bot-narrow-light");
  await tap("right-panel");
  await wait({ key: "bot-inspector" });
  await capture("bot-panel-narrow");
  passed("The bot's panel closes for every bot and opens again beside a narrow chat");
  resize(1280, 800);
  await capture("bot-long-light");

  const notice =
    "The Scripted agent's terms don't allow automations on its Coding Plan or Token Plan. Use an API key instead.";
  await run("scripted.offer-again", { unattended: { allowed: true, notice } });
  await run("settings.set", { id: "bots.defaultModel", value: modelSelection });
  await tap("spaces");
  await tap("open-settings");
  await tap("settings-nav-bots");
  await wait({ text: notice });
  await capture("bot-default-model-notice");
  await run("scripted.offer-again", {});
  await run("settings.reset", { id: "bots.defaultModel" });
  await key("Escape");
  await gone("settings-nav-bots");
  passed("The default model for new bots shows what its agent's terms limit");
}
