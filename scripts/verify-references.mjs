import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FILES = {
  "packages/sync/src/offline-queue.ts": "export class OfflineQueue {}\n",
  "packages/sync/src/index.ts": 'export * from "./offline-queue.ts";\n',
  "packages/sync/test/offline-queue.test.ts": "\n",
  "packages/sync/test/reconcile-local-changes-with-remote-ones-after-a-long-sleep.integration.test.ts":
    "\n",
  "apps/desktop/src/index.ts": 'import "@monodrive/sync";\n',
  ".claude/skills/verify/SKILL.md":
    "---\nname: verify\ndescription: Drive the real app and check the change\n---\nRun it.\n",
  ".claude/skills/release-notes/SKILL.md":
    "---\nname: release-notes\ndescription: Write notes from merged pull requests\n---\nWrite.\n",
};

const LIGHT = { light: "themes.unblock", dark: "themes.unblock", scheme: "light" };

/** Points at a folder, a file, a thread and a skill from the composer, as a person does. */
export async function checkReferences(tools) {
  const {
    run,
    nextTurn,
    finish,
    passed,
    modelSelection,
    repo,
    env,
    wait,
    gone,
    until,
    tap,
    input,
    capture,
  } = tools;
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { env });
  git("add", ".");
  git("commit", "-qm", "Keep edits made offline");
  const thread = (title, model = modelSelection) =>
    run("threads.create", {
      folder: repo,
      title,
      modelSelection: model,
      accessMode: "auto-accept-edits",
    });
  const other = await thread("Offline edits after sleep");
  const { threadId } = await thread("Fix the offline queue");
  const field = "composer-" + threadId;
  const type = (text) => input({ type: "type", text, every: 0 });
  const key = (name) => input({ type: "key", name }, { type: "key-up", name });
  const row = async (text) => {
    await wait({ key: "references", text: text.split(",")[0] });
    return (await capture("references-" + text.replace(/\W+/g, "-"))).find(
      (each) => each.key?.startsWith("reference-") && each.label?.startsWith(text),
    ).key;
  };
  /** An empty thread's composer moves up to the middle once it has loaded, so a press waits. */
  const open = async (id, isEmpty = true) => {
    const composer = "composer-" + id;
    await tap(id);
    let last;
    await until((shown) => {
      const top = shown.find((e) => e.key === composer)?.rect[1];
      const isResting = top !== undefined && top === last && (!isEmpty || top < 700);
      last = top;
      return isResting;
    }, "The composer still moves");
    await tap(composer);
  };

  await open(threadId);
  await type("Is @off");
  await wait({ key: "references", text: "offline-queue.ts" });
  await tap(await row("offline-queue.ts, packages/sync/src"));
  await gone("references");
  await wait({ key: field, text: "Is offline-queue.ts" });
  await run("threads.send", { threadId: other.threadId, text: "Queue the edits" });
  const working = await nextTurn(other.threadId);
  await type("in @edits");
  const listed = await row("Offline edits after sleep, Working");
  const { rect: spot } = (await capture("references-threads")).find((e) => e.key === listed);
  const middle = { x: spot[0] + spot[2] / 2, y: spot[1] + spot[3] / 2 };
  await input({ type: "down", ...middle });
  await capture("references-pressed");
  await input({ type: "up", ...middle });
  await gone("references");
  await finish(working, "queued", "Queued.");
  passed("The menu shows the thread at work, and a held press picks it");
  await type("or @index");
  await wait({ key: "references", text: "apps/desktop/src" });
  await capture("references-two-files");
  await key("Down");
  await key("Tab");
  await gone("references");
  await capture("references-in-composer");
  passed("Files and threads go into the text from a menu at the caret");

  await type("and @pack");
  await wait({ key: "references" });
  await key("Escape");
  await gone("references");
  await type("age");
  await capture("references-closed");
  await key("Backspace");
  await type(" with $verify, not `$HOME`");
  passed("Escape closes the menu and leaves what was typed");

  await key("Enter");
  const { text } = await nextTurn(threadId);
  assert.match(text, /^Is \[offline-queue\.ts\]\(packages\/sync\/src\/offline-queue\.ts\) in \[/);
  assert.ok(text.includes(`"threadId":"${other.threadId}"`), text);
  assert.match(text, /threads_read/);
  assert.match(text, /and @packag/);
  const sent = (await capture("references-sent")).find(
    (e) => e.path.includes("/user-") && e.text?.startsWith("Is "),
  );
  passed("The agent gets the path of each file and is told how to read the thread");

  const press = async ([x, y], right) => {
    const at = { x: x + right, y: y + 11 };
    await input({ type: "down", ...at }, { type: "up", ...at });
  };
  await press(sent.rect, 70);
  await wait({ text: "export class OfflineQueue" });
  await capture("references-sent-file");
  await tap(field);
  await type("Look in @sync");
  await tap(await row("sync, packages"));
  await wait({ key: field, text: "Look in sync" });
  await press((await capture("references-folder")).find((e) => e.key === field).rect, 75);
  await wait({ text: "README.md" });
  await capture("references-folder-open");
  passed("A press opens the file or the folder a message names");

  await open(other.threadId, false);
  await type("/ship the fix");
  await key("Enter");
  const shipping = await nextTurn(other.threadId);
  assert.equal(shipping.text, "/ship the fix");
  await capture("references-sent-command");

  await finish(shipping, "answer", "It is in [the guide](https://unblock.dev/guide).");
  await wait({ text: "It is in the guide" });
  const answer = (await capture("references-answer")).find((e) => e.text?.startsWith("It is in"));
  const rightClick = async ([x, y], right, label) => {
    await input({ type: "secondary-click", x: x + right, y: y + 11 });
    await wait({ key: "popup-menu" });
    await capture(label);
  };
  await rightClick(answer.rect, 65, "references-link-menu");
  await tap("popup-copy");
  await gone("popup-menu");
  const composer = "composer-" + other.threadId;
  await tap(composer);
  const { rect } = (await capture("references-answered")).find((e) => e.key === composer);
  await rightClick(rect, 4, "references-field-menu");
  await tap("popup-paste");
  await wait({ key: composer, text: "https://unblock.dev/guide" });
  passed("A right-click copies a link and pastes it into a message");

  const claude = await thread("Release the queue", {
    instanceId: "claudeAgent",
    model: "claude-opus-5-6",
  });
  await open(claude.threadId);
  await type("/");
  await wait({ key: "references", text: "release-notes" });
  await capture("references-commands");
  await wait({ key: "references", text: "goal" });
  await type("mod");
  await wait({ key: "references", text: "Change the model" });
  await key("Enter");
  await wait({ key: "model-menu" }).catch(() => {});
  await capture("references-model");
  await key("Escape");
  await type("Check it with $ver");
  await tap(await row("verify"));
  await wait({ key: "composer-" + claude.threadId, text: "Check it with verify" });
  const picked = await capture("references-skill");
  await press(picked.find((e) => e.key === "composer-" + claude.threadId).rect, 115);
  await wait({ text: "Run it." });
  await capture("references-skill-open");
  passed("Skills and commands come from the thread's own agent, and a skill opens its file");

  const opus = { instanceId: "claudeAgent", model: "claude-opus-5-6" };
  const high = [{ id: "effort", value: "high" }];
  await run("threads.savePreset", { ...opus, options: high });
  const naming = await thread("Split the sync work");
  await open(naming.threadId);
  await type("Have @");
  await wait({ key: "references", text: "Models" });
  await capture("references-models");
  await type("opus-hi");
  await wait({ key: "references", text: "High" });
  await key("Enter");
  await gone("references");
  await type("review it");
  await capture("references-models-in-composer");
  await key("Enter");
  const named = await nextTurn(naming.threadId);
  assert.ok(named.text.includes(JSON.stringify({ ...opus, options: high })), named.text);
  await finish(named, "named", "On it.");
  await run("threads.send", {
    threadId: naming.threadId,
    text: "Have [Scripted High](unblock://model/agent/scripted/scripted-model) read the queue, then [Opus 5.6 High](unblock://model/claude/claudeAgent/claude-opus-5-6?effort=high) check it on [Studio](unblock://machine/laptop/studio) today",
  });
  const asked = await nextTurn(naming.threadId);
  const { childThreadId } = await asked.run("threads.delegate", {
    title: "Read the queue",
    task: "Read the queue",
    modelSelection,
  });
  const reading = await nextTurn(childThreadId);
  const tagged = (label) =>
    until((shown) => shown.some((e) => e.label === label), "No " + label + " beside its name");
  await tagged("Read the queue, Running");
  await capture("references-delegate-running");
  await finish(reading, "read", "It is fine.");
  await tagged("Read the queue, Done");
  const done = await capture("references-delegate-done");
  await press(done.find((e) => e.role === "link" && e.label?.includes("Scripted")).rect, 20);
  await wait({ key: "subagent-strip" });
  await capture("references-delegate-open");
  passed("A model named in a message shows the delegate it went to, and opens it");

  await run("settings.set", { id: "themes.selected", value: LIGHT });
  await capture("references-delegate-light");
  await tap(threadId);
  await wait({ key: field, text: "Look in sync" });
  await tap(field);
  await run("threads.send", { threadId: other.threadId, text: "Queue the rest" });
  const again = await nextTurn(other.threadId);
  await type("and @off");
  const says = (label) =>
    until((shown) => shown.some((e) => e.label === label && e.role === "menuitem"), "No " + label);
  await says("Offline edits after sleep, Working");
  await capture("references-light-threads");
  await finish(again, "rest", "Queued.");
  await says("Offline edits after sleep");
  for (let left = 3; left; left--) await key("Backspace");
  await type("reconcile");
  await wait({ key: "references", text: "reconcile" });
  await capture("references-light");
  await key("Enter");
  await gone("references");
  await capture("references-long-name");
}
