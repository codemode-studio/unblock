import assert from "node:assert/strict";
import { on, once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";

import { headlessDisplay, settledFrame, withApp } from "../apps/app/inspector.mjs";
import { socketPaths } from "../apps/cli/src/local-kernel.ts";
import { SCRATCH } from "./git-isolation.ts";
import { verification } from "./verification.ts";

const { verify, name, repo, home, env, status, run, un, nextTurn, passed } =
  verification("persistent");
const out = join(SCRATCH, "proof", name);
const session = join(home, "spaces/default/desktop.json");
const open = (drive, args = [], displayEnv = env) =>
  withApp(
    args,
    out,
    async (call) => {
      try {
        await drive(call);
      } catch (error) {
        await call("snap", { path: join(out, "failure.png") }).catch(() => {});
        throw error;
      }
    },
    displayEnv,
  );
const wait = (call, key, text) => call("wait", { key, text, timeout: 10 });
const tap = async (call, key) => {
  await wait(call, key);
  await call("input", { events: [{ type: "tap", key }] });
};
const selectionSaved = async (file, selection) => {
  const watcher = watch(dirname(file));
  const changes = on(watcher, "change", { signal: AbortSignal.timeout(10_000) });
  const kept = () => existsSync(file) && JSON.parse(readFileSync(file, "utf8")).selection;
  try {
    while (kept() !== selection) await changes.next();
  } finally {
    watcher.close();
    await changes.return();
  }
};
const sidebarMoving = (e) => e.key === "sidebar-clip" && e.moving;

function staleKernel() {
  const listener = createServer((client) => {
    client.on("error", () => {});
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
  return listener;
}

await verify(async (socket) => {
  mkdirSync(out, { mode: 0o700 });
  await using display = await headlessDisplay(env);
  const runApp = (drive, args = []) => open(drive, args, display.env);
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
  await runApp(async (call) => {
    await tap(call, other);
    await wait(call, "composer-" + other);
    await tap(call, selected);
    await tap(call, "composer-" + selected);
    await call("input", { events: [{ type: "type", text: draft, every: 0 }] });
    await wait(call, "composer-" + selected, draft);
    await tap(call, "toggle");
    await settledFrame(call, sidebarMoving);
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
  await runApp(async (call) => {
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
  await runApp(async (call) => {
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
    await runApp(
      async (call) => {
        await wait(call, "composer-new");
        assert.equal((await run("spaces.current")).space.id, "default");
        const lab = await un("run", "spaces.current", "--space", "lab", "--input", "{}");
        assert.equal(lab.space.id, "lab");
        await selectionSaved(join(home, "spaces/lab/desktop.json"), "new");
      },
      ["--space", "lab"],
    );
    assert.equal(readFileSync(session, "utf8"), before);
    await un("run", "agent-codex.refresh", "--space", "lab", "--input", "{}");
    const labProviders = JSON.parse(
      await un("run", "threads.providers", "--space", "lab", "--input", "{}"),
    );
    const labProvider = labProviders.find((p) => p.available && p.models?.length);
    assert(labProvider, "expected an available provider in lab space");
    const labThread = (
      await un(
        "run",
        "threads.create",
        "--space",
        "lab",
        "--input",
        JSON.stringify({
          title: "Lab only work",
          folder: repo,
          modelSelection: { instanceId: labProvider.id, model: labProvider.models[0].slug },
          accessMode: "approval-required",
        }),
      )
    ).threadId;
    const labDraft = "Draft isolated to lab.";
    await un(
      "run",
      "settings.set",
      "--space",
      "lab",
      "--input",
      JSON.stringify({ id: "threads.defaultPermissions", value: "auto", layer: "space" }),
    );
    await un("stop", "--space", "lab");
    await runApp(async (call) => {
      await wait(call, "composer-" + other, "Uploads resume offline.");
      await tap(call, "spaces");
      await wait(call, "space-1");
      const { tree: menuTree } = await call("tree");
      assert(
        menuTree.elements.some((e) => !e.exiting && e.text === "Switch space"),
        "sidebar space menu should offer in-place Switch space",
      );
      assert(
        !menuTree.elements.some((e) => !e.exiting && e.text === "Open in new window"),
        "sidebar space menu should not advertise Open in new window",
      );
      await tap(call, "space-1");
      await call("wait", { key: labThread, timeout: 20 });
      await wait(call, "composer-new");
      await wait(call, "access", "Access: Approve for me");
      const { tree: labTree } = await call("tree");
      assert(
        !labTree.elements.some((e) => e.key === other && !e.exiting),
        "default space thread leaked after switching to lab",
      );
      await tap(call, labThread);
      await tap(call, "composer-" + labThread);
      await call("input", { events: [{ type: "type", text: labDraft, every: 0 }] });
      await wait(call, "composer-" + labThread, labDraft);
      await call("snap", { path: join(out, "switched-lab.png") });
      await tap(call, "spaces");
      await tap(call, "space-0");
      await call("wait", {
        key: "composer-" + other,
        text: "Uploads resume offline.",
        timeout: 20,
      });
      const { tree: backTree } = await call("tree");
      assert(
        !backTree.elements.some((e) => e.key === labThread && !e.exiting),
        "lab thread leaked after switching back to default",
      );
      await tap(call, "spaces");
      await tap(call, "open-spaces");
      await tap(call, "space-row-1");
      await wait(call, "space-launch", "Open in new window");
      await tap(call, "workspace-page-close");
      await wait(call, "composer-" + other, "Uploads resume offline.");
      await call("snap", { path: join(out, "switched-back.png") });
      await tap(call, "new-thread");
      await tap(call, "composer-new");
      await call("input", {
        events: [{ type: "type", text: "Unsent persistent choice", every: 0 }],
      });
      await wait(call, "composer-new", "Unsent persistent choice");
      await tap(call, "access");
      await tap(call, "access-auto-accept-edits");
      await wait(call, "access", "Access: Accept edits");
      await tap(call, "model");
      await tap(call, "rail-codex");
      await tap(call, "model-gpt-6-luna");
      await wait(call, "model", "Model: GPT-6 Luna");
      await tap(call, "spaces");
      await tap(call, "space-1");
      await wait(call, "composer-" + labThread, labDraft);
      await tap(call, "spaces");
      await tap(call, "space-0");
      await call("wait", {
        key: "composer-new",
        text: "Unsent persistent choice",
        timeout: 20,
      });
      await wait(call, "access", "Access: Accept edits");
      await wait(call, "model", "Model: GPT-6 Luna");
    });
    assert.equal(
      JSON.parse(readFileSync(join(home, "spaces/lab/desktop.json"), "utf8")).selection,
      labThread,
    );
    const labDrafts = JSON.parse(
      readFileSync(join(home, "spaces/lab/desktop-drafts.json"), "utf8"),
    );
    assert.equal(labDrafts.text["composer-" + labThread], labDraft);
    assert.equal(labDrafts.text["composer-" + selected], undefined);
    assert.deepEqual(labDrafts.pending?.choices ?? [], []);
    assert.equal(JSON.parse(readFileSync(session, "utf8")).selection, "new");
    const defaultDrafts = JSON.parse(readFileSync(drafts, "utf8"));
    assert.equal(defaultDrafts.text["composer-" + selected], draft);
    assert.equal(defaultDrafts.text["composer-" + labThread], undefined);
    assert.equal(defaultDrafts.pending?.choices?.length, 1);
    assert.equal(defaultDrafts.pending.choices[0].runtimeMode, "auto-accept-edits");
    assert.equal(defaultDrafts.pending.choices[0].modelSelection?.instanceId, "codex");
    assert.equal(defaultDrafts.pending.choices[0].modelSelection?.model, "gpt-6-luna");

    const assertOnlyLastPick = () => {
      const { choices } = JSON.parse(readFileSync(drafts, "utf8")).pending;
      assert.equal(choices.length, 1);
      assert.equal(choices[0].modelSelection.model, "gpt-6-luna");
      assert.equal(choices[0].runtimeMode, undefined);
    };
    await runApp(async (call) => {
      await wait(call, "composer-new", "Unsent persistent choice");
      await wait(call, "access", "Access: Accept edits");
      await wait(call, "model", "Model: GPT-6 Luna");
      await wait(call, "send");
      await tap(call, "send");
      await wait(call, "thread-options");
      const listed = await run("threads.list");
      const createdId = listed.threads.find(
        (entry) => entry.threadId !== selected && entry.threadId !== other,
      )?.threadId;
      assert(createdId, "expected threads.create to persist the new thread");
      const { projection: created } = await run("threads.get", { threadId: createdId });
      assert.equal(created.thread.runtimeMode, "auto-accept-edits");
      assert.equal(created.thread.modelSelection?.instanceId, "codex");
      assert.equal(created.thread.modelSelection?.model, "gpt-6-luna");
      await wait(call, "composer-" + createdId);
      await tap(call, "new-thread");
      await wait(call, "composer-new");
      await wait(call, "access", "Access: Full access");
      await wait(call, "model", "Model: GPT-6 Luna");
      await tap(call, other);
      await wait(call, "composer-" + other, "Uploads resume offline.");
      await selectionSaved(session, other);
    });
    assertOnlyLastPick();
    passed(
      "Persistent mode preserved explicit draft model/access across space switches and reopen, followed late No Project settings, and kept only the last model on send",
    );

    const direct = ["--kernel-socket", socket];
    const writeDraft = async (call) => {
      await tap(call, selected);
      await tap(call, "composer-" + selected);
      await call("input", { events: [{ type: "type", text: "Only in this window", every: 0 }] });
      await wait(call, "composer-" + selected, "Only in this window");
      await tap(call, "spaces");
      await tap(call, "space-1");
    };
    await runApp(async (call) => {
      await writeDraft(call);
      await wait(call, labThread);
      await tap(call, "spaces");
      await tap(call, "space-0");
      await wait(call, "composer-" + selected, "Only in this window");
      await tap(call, "new-thread");
      await tap(call, "composer-new");
      await call("input", { events: [{ type: "type", text: "Start in this project", every: 0 }] });
      await wait(call, "composer-new", "Start in this project");
      await tap(call, "access");
      await tap(call, "access-auto-accept-edits");
      await wait(call, "access", "Access: Accept edits");
      await tap(call, "model");
      await tap(call, "rail-codex");
      await tap(call, "model-gpt-6-luna");
      await wait(call, "model", "Model: GPT-6 Luna");
      await tap(call, "spaces");
      await tap(call, "space-1");
      await wait(call, labThread);
      await tap(call, "spaces");
      await tap(call, "space-0");
      await wait(call, "composer-new", "Start in this project");
      await wait(call, "access", "Access: Accept edits");
      await wait(call, "model", "Model: GPT-6 Luna");
    }, direct);
    assert.equal(JSON.parse(readFileSync(drafts, "utf8")).text["composer-" + selected], draft);
    assertOnlyLastPick();
    passed(
      "Direct connections keep unsaved drafts and explicit choices in memory across space switches",
    );

    await un("stop", "--space", "lab");
    await runApp(
      async (call) => {
        await wait(call, "composer-" + other);
        await tap(call, "spaces");
        await wait(call, "space-1");
        const { tree } = await call("tree");
        assert(tree.elements.some((e) => !e.exiting && e.text === "Stopped"));
      },
      [...direct, "--session", session],
    );
    passed("Saving a direct connection’s session does not enable starting stopped spaces");
    const sibling = staleKernel();
    try {
      sibling.listen(socketPaths(home, "lab").socket);
      await once(sibling, "listening");
      await runApp(async (call) => {
        await writeDraft(call);
        await wait(call, "space-error");
        await tap(call, "workspace-page-close");
        await wait(call, "composer-" + selected, "Only in this window");
      }, direct);
      assert(!sibling.listening, "the destination must have answered hello");
      passed("A destination that drops after hello leaves the current space and draft open");
    } finally {
      if (sibling.listening) sibling.close();
    }
  } finally {
    await un("stop", "--space", "lab");
  }
  passed(
    "Switching spaces in place started a stopped space, isolated sessions and drafts, and preserved Settings new-window launch",
  );

  await un("stop");
  const probe = join(socket, "..", name.slice(-8));
  const listener = staleKernel();
  let linked;
  try {
    listener.listen(probe);
    await once(listener, "listening");
    linkSync(probe, socket);
    linked = statSync(probe);
    await runApp(async (call) => {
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
