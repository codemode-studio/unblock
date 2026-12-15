import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import theme from "./fixtures/themes.resolve.json" with { type: "json" };

const find = (elements, key) => elements.find((element) => element.key === key);
const shows = (elements, parent, text) =>
  elements.some((e) => e.path.includes(`/${parent}/`) && e.text === text);

function destructiveButton(elements, key) {
  const button = find(elements, key);
  const glyph = elements.find((e) => e.path.startsWith(button.path + "/") && e.color);
  assert.equal(button.fill, "#00000000", key);
  assert.equal(glyph?.color, theme.colors["status-danger"].toLowerCase() + "ff", key);
  assert.equal(button.rect[3], 32, key);
  assert.equal(button.shadows?.length ?? 0, 0, key);
}

function workingBot(elements) {
  const bots = elements.filter((e) => e.path.includes("/entry-bots/"));
  const ring = bots.find((e) => e.radius > 12 && e.fill === "#00000000");
  assert(ring, "Working bot has no ring");
  const parent = ring.path.slice(0, ring.path.lastIndexOf("/"));
  const letter = bots.find((e) => e.text === "C" && e.path.startsWith(parent));
  assert(letter, "Working bot has no initial");
  const avatar = bots.find((e) => e.path === letter.path.slice(0, letter.path.lastIndexOf("/")));
  assert(avatar);
  for (const axis of [0, 1]) {
    const center = letter.rect[axis] + letter.rect[axis + 2] / 2;
    assert.equal(Math.round(ring.rect[axis]) + ring.rect[axis + 2] / 2, Math.round(center));
  }
  return [avatar.rect, ring.rect];
}

process.chdir(import.meta.dirname);
execFileSync("cargo", ["build", "--locked", "--bin", "unblock"], { stdio: "inherit" });
mkdirSync("../../.scratch/app", { recursive: true });
const out = mkdtempSync("../../.scratch/app/verify-");
console.log("Evidence in", resolve(out));
const path = out + "/app.sock";
const watcher = watch(out);
const ready = once(watcher, "change", { signal: AbortSignal.timeout(15000) });
const app = spawn("../../.scratch/target/app/debug/unblock", ["--inspect-socket", path], {
  stdio: "inherit",
});
const exited = once(app, "exit");
let socket;
try {
  await Promise.race([ready, exited]);
  assert(existsSync(path), "Unblock exited before creating the inspector socket");
  socket = connect(path);
  socket.setTimeout(15000, () => socket.destroy(new Error("Rune inspector timed out")));
  const replies = createInterface({ input: socket })[Symbol.asyncIterator]();
  let id = 0;
  async function call(method, params = {}) {
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await replies.next();
    assert(!line.done, "Unblock closed the inspector during " + method);
    const reply = JSON.parse(line.value);
    if (reply.error) throw new Error(method + ": " + reply.error.message);
    assert.equal(reply.id, id);
    return reply.result;
  }
  async function input(...events) {
    await call("input", { events });
    await call("clock", { advance: 0.5 });
  }
  const tap = (key) => input({ type: "tap", key });
  const press = (name) => input({ type: "key", name }, { type: "key-up", name });

  async function capture(name) {
    const { tree } = await call("tree");
    const file = out + "/" + name;
    writeFileSync(file + ".json", JSON.stringify(tree));
    const image = await call("snap", { path: file + ".png" });
    assert(image.bytes > 0);
    return tree.elements.filter((element) => !element.exiting);
  }

  await call("wait", { key: "thread-003" });
  await call("clock", { mode: "virtual", advance: 0.5 });
  await tap("bot-chief");
  const selected = await capture("bot-selected");
  await tap("bots");
  await call("clock", { advance: 0.5 });
  const stack = await capture("bot-stack");
  await tap("bots");
  await call("clock", { advance: 0.5 });
  assert.deepEqual(workingBot(stack), workingBot(selected));
  await tap("thread-003");
  await tap("thread-options");
  await press("Down");
  await press("Down");
  await press("Right");
  const submenu = await capture("snooze");
  assert(find(submenu, "snooze-1h")?.focused);
  await press("Escape");
  const parent = await capture("returned");
  assert(!find(parent, "snooze-1h"));
  assert(find(parent, "options-snooze")?.focused);
  await input({ type: "move", key: "options-snooze" });
  await call("wait", { key: "snooze-tomorrow" });
  await tap("snooze-tomorrow");
  await tap("thread-options");
  const snoozed = await capture("snoozed");
  assert(find(snoozed, "options-wake"));
  assert(!find(snoozed, "thread-003"));
  await tap("options-wake");
  assert(find(await capture("awake"), "thread-003"));
  await tap("thread-options");
  await tap("options-delete");
  destructiveButton(await capture("delete-thread"), "delete-confirmed");
  await tap("delete-cancel");

  const toggle = find((await call("tree")).tree.elements, "right-panel").rect;
  await tap("right-panel");
  const picker = await capture("surface-picker");
  assert.deepEqual(find(picker, "right-panel").rect, toggle);
  assert(find(picker, "surface-diff"));
  await tap("surface-diff");
  const diff = await capture("diff");
  assert(shows(diff, "diff-view", "fetch-releases.ts"));
  await tap("diff-file-0");
  assert(!find((await call("tree")).tree.elements, "diff-line-0-new-19"));
  await tap("diff-file-0");
  await tap("diff-scope");
  await tap("scope-working-tree");
  const working = await capture("uncommitted");
  assert(shows(working, "diff-view", "changelog.ts"));
  assert(!shows(working, "diff-view", "og-images.ts"));
  await tap("diff-scope");
  const scopes = await capture("scopes");
  const commit = scopes.find((e) => e.label === "Update the Open Graph generator");
  await tap(commit.key);
  const committed = await capture("commit");
  assert(shows(committed, "diff-view", "og-images.ts"));
  assert(!shows(committed, "diff-view", "fetch-releases.ts"));
  await tap("diff-scope");
  await tap("scope-last-turn");
  const turn = await capture("last-turn");
  assert(shows(turn, "diff-view", "fetch-releases.ts"));
  assert(!shows(turn, "diff-view", "changelog.ts"));
  await tap("diff-line-0-new-19");
  const note = "Can we cap the retry delay?";
  await input({ type: "type", text: note, every: 0 });
  await tap("right-panel");
  await tap("right-panel");
  const writing = await capture("inline-comment");
  assert(shows(writing, "diff-view", note), "The unfinished comment survives closing the panel");
  await tap("comment-add");
  const attached = await capture("attached");
  assert(shows(attached, "review-comments", note));
  await tap("thread-001");
  assert(!find((await call("tree")).tree.elements, "review-comments"));
  await tap("thread-003");
  assert(shows((await call("tree")).tree.elements, "review-comments", note));
  await tap("send");
  const reviewed = await capture("reviewed");
  assert(!find(reviewed, "review-comments"));
  assert(
    reviewed.some(
      (e) =>
        e.path.includes("/transcript-thread-003/") &&
        e.text?.includes("fetch-releases.ts:19") &&
        e.text.includes(note),
    ),
  );
  await tap("right-panel");
  assert.deepEqual(find((await call("tree")).tree.elements, "right-panel").rect, toggle);
  console.log("PASS panel toggle, file disclosure, scope, inline comment and thread isolation");

  await tap("thread-001");
  const approval = await capture("approval");
  assert(find(approval, "decide-accept"));
  assert(find(approval, "needs-you-thread-001"));
  assert(!find(approval, "send"));
  await tap("decide-accept");
  const answered = await capture("answered");
  assert(!find(answered, "needs-you-thread-001"));
  assert(find(answered, "send"));
  assert(shows(answered, "transcript-thread-001", "Allow once"));

  await tap("thread-002");
  await tap("choice-1");
  await tap("answer");
  const reply = await capture("reply");
  assert(shows(reply, "transcript-thread-002", "Daylight"));
  assert(find(reply, "send"));
  assert(!find(reply, "answer"));

  await tap("new-thread");
  await tap("draft-project");
  await tap("draft-project-project-vorea");
  await tap("draft-workspace");
  await tap("draft-folder");
  await tap("model");
  const models = await capture("models");
  const track = find(models, "effort").shadows;
  assert.deepEqual(
    track.map((s) => [s.y, s.spread]),
    [
      [0, 0.5],
      [-0.5, 0],
    ],
  );
  assert.deepEqual(find(models, "model-rail").shadows, track);
  const neutral = find(models, "mode").shadows;
  const primary = find(models, "send").shadows;
  for (const layers of [neutral, primary]) {
    assert.deepEqual(
      layers.map((s) => [s.y, s.blur, s.spread]),
      [
        [1, 2, 0],
        [0, 0, 0.5],
        [-0.5, 0, 0],
      ],
    );
  }
  assert.notEqual(primary[1].color, neutral[1].color);
  assert(!find(models, "model-menu").clips);
  await tap("presets-edit");
  const presets = await capture("presets");
  assert(!find(presets, "presets-editor").clips);
  destructiveButton(presets, "preset-1-delete");
  assert.equal(find(presets, "presets-reset").fill, "#00000000");
  for (const key of [
    "preset-1-model",
    "preset-1-effort",
    "preset-1-mode",
    "presets-add",
    "presets-done",
  ]) {
    const control = find(presets, key);
    assert.equal(control.rect[3], 32, key);
    assert.deepEqual(control.shadows, key === "presets-done" ? primary : neutral, key);
  }
  await tap("presets-done");
  await tap("rail-codex");
  await tap("model-gpt-6.3-astra");
  const draft = await capture("draft");
  for (const key of ["draft-project", "draft-workspace", "model", "access", "send"]) {
    assert.equal(find(draft, key).rect[3], 28, key);
  }
  assert.equal(find(draft, "draft-project")?.label, "vorea");
  assert.equal(find(draft, "draft-workspace")?.label, "Current checkout");
  assert(find(draft, "composer-draft")?.focused);
  const message = "Restore the workspace on launch";
  await input({ type: "type", text: message, every: 0 });
  await press("Enter");
  const sent = await capture("sent");
  assert.equal(find(sent, "thread-options").rect[3], find(sent, "thread-details").rect[3]);
  assert.equal(find(sent, "thread-new-1")?.label, message);
  assert(shows(sent, "header-thread-new-1", "vorea"));
  assert(shows(sent, "transcript-thread-new-1", message));
  assert(find(sent, "model")?.label.includes("GPT-6.3 Astra"));

  await tap("Inbox");
  const inbox = await capture("inbox");
  assert(shows(inbox, "page-header", "Inbox"));
  await tap("spaces");
  const spaces = await capture("spaces");
  const trigger = spaces.find((e) => e.path.includes("/spaces/") && e.text === "P");
  const current = spaces.find((e) => e.path.includes("/spaces-menu/") && e.text === "P");
  assert(trigger && current);
  assert.equal(current.rect[0], trigger.rect[0], "The active space must align with its trigger");
  for (const name of ["Personal", "Work"]) {
    assert(shows(inbox, "spaces", name[0]));
    const row = spaces.find((e) => e.path.includes("/spaces-menu/") && e.label === name);
    assert(row && shows(spaces, row.key, name[0]), name + " tile missing from the space switcher");
  }
  await press("Escape");
  assert(!find((await call("tree")).tree.elements, "spaces-menu"));
  console.log("PASS approval, question, keyboard and hover menus, snooze/wake, new thread, spaces");
  assert(!find(inbox, "gallery"));
  console.log("GAP Inbox has no start-thread flow");
} finally {
  watcher.close();
  socket?.destroy();
  app.kill();
  await exited;
  rmSync(path, { force: true });
}
