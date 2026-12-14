import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const find = (elements, key) => elements.find((element) => element.key === key);
const shows = (elements, parent, text) =>
  elements.some((e) => e.path.includes(`/${parent}/`) && e.text === text);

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
    return tree.elements;
  }

  await call("wait", { key: "thread-003" });
  await call("clock", { mode: "virtual", advance: 0.5 });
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
  assert(!find(reply, "answer"));

  await tap("new-thread");
  await tap("draft-project");
  await tap("draft-project-project-vorea");
  await tap("draft-workspace");
  await tap("draft-folder");
  await tap("model");
  await tap("rail-codex");
  await tap("model-gpt-6.3-astra");
  const draft = await capture("draft");
  assert.equal(find(draft, "draft-project")?.label, "vorea");
  assert.equal(find(draft, "draft-workspace")?.label, "Current checkout");
  assert(find(draft, "composer-draft")?.focused);
  const message = "Restore the workspace on launch";
  await input({ type: "type", text: message, every: 0 });
  await press("Enter");
  const sent = await capture("sent");
  assert.equal(find(sent, "thread-new-1")?.label, message);
  assert(shows(sent, "header-thread-new-1", "vorea"));
  assert(shows(sent, "transcript-thread-new-1", message));
  assert(find(sent, "model")?.label.includes("GPT-6.3 Astra"));

  await tap("Inbox");
  const inbox = await capture("inbox");
  assert(shows(inbox, "page-header", "Inbox"));
  console.log("PASS approval, question, keyboard and hover menus, snooze/wake, new thread");
  if (find(inbox, "gallery")) console.log("GAP Inbox opens the component gallery");
} finally {
  watcher.close();
  socket?.destroy();
  app.kill();
  await exited;
  rmSync(path, { force: true });
}
