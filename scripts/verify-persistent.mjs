import assert from "node:assert/strict";
import { once } from "node:events";
import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { settledFrame, withApp } from "../apps/app/inspector.mjs";
import { SCRATCH } from "./git-isolation.ts";
import { verification } from "./verification.ts";

const { verify, name, repo, home, env, status, run, un, nextTurn, passed } =
  verification("persistent");
const out = join(SCRATCH, "proof", name);
const session = join(home, "spaces/default/desktop.json");
const open = (drive, args = []) =>
  withApp(
    args,
    out,
    async (call) => {
      try {
        await drive(call);
      } catch (error) {
        await call("snap", { path: join(out, "failure.png") });
        throw error;
      }
    },
    env,
  );
const wait = (call, key, text) => call("wait", { key, text, timeout: 10 });
const tap = async (call, key) => {
  await wait(call, key);
  await call("input", { events: [{ type: "tap", key }] });
};
const sidebarMoving = (e) => e.key === "sidebar-clip" && e.moving;

await verify(async (socket) => {
  mkdirSync(out, { mode: 0o700 });
  const create = async (title) =>
    (
      await run("threads.create", {
        title,
        folder: repo,
        modelSelection: { instanceId: "scripted", model: "scripted-model" },
        accessMode: "approval-required",
      })
    ).threadId;
  const draft = "Review the local queue before sending.";
  const first = await status();
  const selected = await create("Review offline sync");
  const other = await create("Check uploads");
  const { runId } = await run("threads.send", { threadId: other, text: "Check uploads offline" });
  const agent = await nextTurn(other);
  assert.equal(agent.runId, runId);
  await open(async (call) => {
    await tap(call, other);
    await wait(call, "composer-" + other);
    await tap(call, selected);
    await tap(call, "composer-" + selected);
    await call("input", { events: [{ type: "type", text: draft, every: 0 }] });
    await wait(call, "composer-" + selected, draft);
    await tap(call, "toggle");
    await wait(call, "toggle");
  });
  assert.equal(await status(), first);
  const saved = JSON.parse(readFileSync(session, "utf8"));
  assert.equal(saved.selection, selected);
  const drafts = join(home, "spaces/default/desktop-drafts.json");
  assert.equal(statSync(drafts).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(drafts, "utf8")).text["composer-" + selected], draft);
  assert.equal((await run("threads.get", { threadId: selected })).projection.runs.length, 0);
  assert.equal(saved.showSidebar, false);
  assert.equal(statSync(session).mode & 0o777, 0o600);
  await run("scripted.text", {
    turn: agent.turn,
    itemId: "upload",
    text: "Uploads resume offline.",
    completed: true,
  });
  await run("scripted.complete", { turn: agent.turn });
  const finished = await run("threads.wait", { threadId: other, runId, timeoutSeconds: 15 });
  assert.equal(finished.resultRun.status, "completed");
  passed(
    "Closing the desktop left the same kernel running and its agent finished without a window",
  );
  await open(async (call) => {
    await wait(call, "composer-" + selected, draft);
    const tree = await settledFrame(call, sidebarMoving);
    assert.equal(tree.elements.find((e) => e.key === "sidebar-clip").rect[2], 8);
    assert(!tree.elements.some((e) => e.key === other && !e.exiting));
    await call("snap", { path: join(out, "restored.png") });
    await tap(call, "toggle");
    await settledFrame(call, sidebarMoving);
    await call("clock", { mode: "wall" });
    await tap(call, other);
    await wait(call, "composer-" + other, "Uploads resume offline.");
    await tap(call, "developer");
    await wait(call, "kernel-status", "Connected");
    await un("stop");
    await wait(call, "kernel-status", "Reconnecting");
    await assert.rejects(
      un("status", "--json"),
      (error) => error.code === 3 && JSON.parse(error.stdout).running === false,
    );
  });
  passed(
    "Reopening restored the selected thread, collapsed sidebar and private draft without sending it",
  );
  const backup = join(home, "snapshot");
  await un("backup", backup);
  env.UNBLOCK_HOME = join(home, "recovered");
  try {
    await un("restore", backup);
    const recovered = join(env.UNBLOCK_HOME, "spaces/default/desktop-drafts.json");
    assert.equal(statSync(recovered).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(recovered, "utf8")).text["composer-" + selected], draft);
    passed("Restoring the stopped space into a fresh home kept the unsent draft private");
  } finally {
    env.UNBLOCK_HOME = home;
  }
  delete env.UNBLOCK_TEST_KERNEL;
  try {
    await assert.rejects(un("serve", "--ensure"), /scratch environment/);
  } finally {
    env.UNBLOCK_TEST_KERNEL = "1";
  }
  passed("A stopped test workspace refused to start without its scratch environment");
  await open(async (call) => {
    await wait(call, "composer-" + other, "Uploads resume offline.");
    assert.notEqual(await status(), first);
    await call("snap", { path: join(out, "restarted.png") });
  });
  const { projection } = await run("threads.get", { threadId: other });
  assert.equal(projection.runs.length, 1);
  passed("Cold launch started a detached kernel on the same home with no duplicate run");
  const before = readFileSync(session, "utf8");
  await run("spaces.create", { id: "lab", name: "Lab" });
  try {
    await open(
      async (call) => {
        await wait(call, "composer-new");
        assert.equal((await run("spaces.current")).space.id, "default");
        const lab = await un("run", "spaces.current", "--space", "lab", "--input", "{}");
        assert.equal(lab.space.id, "lab");
      },
      ["--space", "lab"],
    );
    assert.equal(
      JSON.parse(readFileSync(join(home, "spaces/lab/desktop.json"), "utf8")).selection,
      "new",
    );
    assert.equal(readFileSync(session, "utf8"), before);
  } finally {
    await un("stop", "--space", "lab");
  }
  passed("Opening a stopped space kept the first space and its saved navigation intact");

  await un("stop");
  const probe = join(socket, "..", name.slice(-8));
  const listener = createServer((client) => {
    client.once("data", () => {
      listener.close();
      const result = {
        protocol: 1,
        machine: { id: "probe" },
        version: "0.0.0",
        testKernel: true,
        caller: { who: "person", level: "full-access", fenced: false },
      };
      client.end(JSON.stringify({ jsonrpc: "2.0", id: "0", result }) + "\n");
    });
  });
  let linked;
  try {
    listener.listen(probe);
    await once(listener, "listening");
    linkSync(probe, socket);
    linked = statSync(probe);
    await open(async (call) => {
      await wait(call, "composer-" + other, "Uploads resume offline.");
      await status();
      assert.equal((await run("threads.get", { threadId: other })).projection.runs.length, 1);
    });
  } finally {
    if (listener.listening) listener.close();
    const current = statSync(socket, { throwIfNoEntry: false });
    if (linked && current?.dev === linked.dev && current.ino === linked.ino) unlinkSync(socket);
  }
  passed("The open window recovered from a stale socket and showed the completed run once");
});
