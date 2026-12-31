import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import { invoke, scripted, type ScriptedKernel, start } from "./scripted-kernel.ts";

const main = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));

const checksumOf = (root: string, space: string) => {
  const hash = NodeCrypto.createHash("sha256").update(JSON.stringify(space));
  const visit = (relative: string) => {
    const path = NodePath.join(root, relative);
    const info = NodeFS.lstatSync(path);
    if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, "directory"]));
      for (const name of NodeFS.readdirSync(path).toSorted()) visit(NodePath.join(relative, name));
      return;
    }
    hash.update(JSON.stringify([relative, info.mode & 0o100, info.size]));
    hash.update(NodeFS.readFileSync(path));
  };
  visit("");
  return hash.digest("hex");
};

const updateChecksum = (directory: string) => {
  const manifestPath = NodePath.join(directory, "manifest.json");
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
  manifest.sha256 = checksumOf(NodePath.join(directory, "space"), manifest.space);
  NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest) + "\n", { mode: 0o600 });
};

const un = (home: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawnSync(process.execPath, [main, ...args], {
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      UNBLOCK_SPACE: undefined,
      UNBLOCK_MACHINE: undefined,
      UNBLOCK_THREAD_HOME: undefined,
      UNBLOCK_THREAD_SOCKET: undefined,
      UNBLOCK_THREAD_CREDENTIAL: undefined,
      ...env,
    },
    encoding: "utf8",
  });

const chat = async (run: ScriptedKernel["run"]) => {
  const { threadId } = await run(
    invoke<{ threadId: string }>("bots.send", { bot: "Notes", text: "Plan" }),
  );
  const { turn } = await run(invoke<{ turn: number }>("scripted.next-turn", { threadId }));
  await run(invoke("scripted.complete", { turn }));
  await run(invoke("threads.wait", { threadId, timeoutSeconds: 30 }));
  return threadId;
};

it("recovers a stopped space, including SQLite WAL commits, bot notes, threads and attachments", async () => {
  const kernel = await start("backup-");
  const { home, run } = kernel;
  const space = NodePath.join(home, "spaces", "default");
  const directory = NodePath.join(home, "snapshot");
  try {
    await run(
      invoke("bots.create", {
        name: "Notes",
        modelSelection: scripted,
        accessMode: "approval-required",
      }),
    );
    const note = { bot: "Notes", path: "plan.md" };
    await run(invoke("bots.memoryWrite", { ...note, content: "Private note" }));
    const threadId = await chat(run);
    expect(un(home, ["backup", directory]).stderr).toContain("un stop");
    expect(NodeFS.existsSync(directory)).toBe(false);
    expect(un(home, ["stop"]).status).toBe(0);
    const draft = NodePath.join(space, "desktop-drafts.json");
    const temporary = NodePath.join(space, "desktop-drafts.123-456.tmp");
    NodeFS.writeFileSync(draft, "saved");
    NodeFS.writeFileSync(temporary, "unfinished");
    NodeFS.writeFileSync(NodePath.join(space, "desktop-drafts.lock"), "");
    NodeFS.writeFileSync(NodePath.join(space, "desktop-shown.json"), "{}");
    const attachment = NodePath.join(space, "data/threads/userdata/attachments/test");
    NodeFS.writeFileSync(attachment, "private attachment");
    NodeFS.writeFileSync(NodePath.join(space, "data/threads/worktrees/omitted"), "work");
    NodeFS.mkdirSync(NodePath.join(space, "secrets"), { recursive: true });
    const secret = NodePath.join(space, "secrets/test");
    NodeFS.writeFileSync(secret, "private secret");
    const db = new DatabaseSync(NodePath.join(space, "data.db"));
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe AS SELECT 42 AS value");
      const backup = un(home, ["backup", directory]);
      expect(backup.status, backup.stderr).toBe(0);
      expect(NodeFS.existsSync(NodePath.join(directory, "space/desktop-drafts.lock"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(directory, "space/desktop-shown.json"))).toBe(false);
      expect(backup.stdout + backup.stderr).not.toContain("private secret");
    } finally {
      db.close();
    }
    expect(NodeFS.statSync(directory).mode & 0o777).toBe(0o700);
    expect(un(home, ["backup", directory]).status).toBe(1);
    expect(un(home, ["restore", directory]).status).toBe(1);
    NodeFS.renameSync(space, NodePath.join(home, "original"));
    const restored = un(home, ["restore", directory]);
    expect(restored.status, restored.stderr).toBe(0);
    expect(NodeFS.existsSync(temporary)).toBe(false);
    expect(NodeFS.readFileSync(draft, "utf8")).toBe("saved");
    expect(NodeFS.existsSync(NodePath.join(space, "data/threads/worktrees/omitted"))).toBe(false);
    expect(NodeFS.readFileSync(attachment, "utf8")).toBe("private attachment");
    expect(NodeFS.readFileSync(secret, "utf8")).toBe("private secret");
    expect(NodeFS.statSync(secret).mode & 0o777).toBe(0o600);
    const copy = new DatabaseSync(NodePath.join(space, "data.db"), { readOnly: true });
    try {
      expect(copy.prepare("SELECT value FROM probe").get()?.value).toBe(42);
    } finally {
      copy.close();
    }
    await kernel.restart();
    expect(await run(invoke("bots.memoryRead", note))).toMatchObject({ content: "Private note" });
    expect(await run(invoke("bots.get", { bot: note.bot }))).toMatchObject({ bot: { threadId } });
    expect(await run(invoke("threads.get", { threadId }))).toMatchObject({
      projection: { thread: { title: "Notes" } },
    });
  } finally {
    await kernel.stop();
  }
});

it.each([true, false])(
  "keeps user settings and takes over restored routines and automations with automations initially enabled = %s",
  async (enabled) => {
    const [source, target] = await Promise.all([start("backup-source-"), start("backup-target-")]);
    try {
      const { home, run } = source;
      const setting = "automations.maxRunning";
      await run(invoke("spaces.create", { id: "work" }));
      await run(invoke("settings.set", { id: setting, layer: "user", value: 7 }));
      await run(
        invoke("settings.set", { id: "threads.autoSettleAfterDays", layer: "space", value: 14 }),
      );
      await run(
        invoke("bots.create", {
          name: "Notes",
          modelSelection: scripted,
          accessMode: "auto-accept-edits",
        }),
      );
      const history = await chat(run);
      const { automationId } = await run(
        invoke<{ automationId: string }>("bots.addRoutine", {
          bot: "Notes",
          name: "Check notes",
          prompt: "Review",
          triggers: [{ kind: "manual" }],
        }),
      );
      const folder = NodePath.join(home, "independent-project");
      NodeFS.mkdirSync(folder);
      const { project } = await run(
        invoke<{ project: { id: string } }>("projects.add", { folder }),
      );
      const other = await run(
        invoke<{ automationId: string }>("bots.addRoutine", {
          bot: "Notes",
          name: "Check project",
          prompt: "Review",
          triggers: [{ kind: "manual" }],
          projectId: project.id,
        }),
      );
      const { automation: own } = await run(
        invoke<{ automation: { id: string } }>("automations.create", {
          name: "Review the project",
          prompt: "Review",
          triggers: [{ kind: "schedule", everyMinutes: 60 }],
          projectId: project.id,
          modelSelection: scripted,
          accessMode: "auto-accept-edits",
          workspace: "folder",
        }),
      );
      if (!enabled)
        await run(invoke("extensions.setEnabled", { id: "automations", enabled: false }));
      const directory = NodePath.join(home, "snapshot");
      expect(un(home, ["stop"]).status).toBe(0);
      const snapshot = un(home, ["backup", directory]);
      expect(snapshot.status, snapshot.stderr).toBe(0);
      await target.run(invoke("settings.set", { id: setting, layer: "user", value: 9 }));
      expect(un(target.home, ["stop"]).status).toBe(0);
      NodeFS.renameSync(
        NodePath.join(target.home, "spaces/default"),
        NodePath.join(target.home, "previous"),
      );
      const restored = un(target.home, ["restore", directory]);
      expect(restored.status, restored.stderr).toBe(0);
      await target.restart();
      if (!enabled) {
        await target.run(invoke("extensions.setEnabled", { id: "automations", enabled: true }));
        await target.restart();
      }
      expect(await target.run(invoke("settings.get", { id: setting }))).toMatchObject({
        value: 9,
      });
      expect(
        await target.run(invoke("settings.get", { id: "threads.autoSettleAfterDays" })),
      ).toMatchObject({ value: 14 });
      const { bot } = await target.run(
        invoke<{ bot: { memoryPath: string } }>("bots.get", { bot: "Notes" }),
      );
      const { automation } = await target.run(
        invoke<{ automation: { projectId: string } }>("automations.get", { automationId }),
      );
      expect(
        await target.run(invoke("projects.get", { projectId: automation.projectId })),
      ).toMatchObject({ project: { workspaceRoot: bot.memoryPath } });
      expect(
        await target.run(invoke("automations.get", { automationId: other.automationId })),
      ).toMatchObject({
        automation: { projectId: project.id },
      });
      const mine = { automationId: own.id };
      expect(await target.run(invoke("automations.scheduling", mine))).toMatchObject({
        local: true,
      });
      expect(await target.run(invoke("automations.get", mine))).toMatchObject({
        automation: { enabled: false, nextRunAt: null },
      });
      expect(
        await target.run(invoke("automations.update", { ...mine, enabled: true })),
      ).toMatchObject({ automation: { enabled: true, nextRunAt: expect.any(Number) } });
      expect(
        await target.run(invoke("threads.list", { owner: { extension: "bots" } })),
      ).toMatchObject({
        threads: [{ threadId: history }],
      });
      expect(JSON.parse(snapshot.stdout)).toMatchObject({
        excluded: ["userSettings", "userSecrets"],
      });
    } finally {
      await Promise.all([source.stop(), target.stop()]);
    }
  },
);

it("rejects thread shells, symlinks and damaged backups without publishing partial files", async () => {
  const kernel = await start("backup-refused-");
  const { home } = kernel;
  const directory = NodePath.join(home, "snapshot");
  const space = NodePath.join(home, "spaces", "default");
  try {
    expect(un(home, ["stop"]).status).toBe(0);
    expect(un(home, ["backup", directory], { UNBLOCK_THREAD_CREDENTIAL: "test" }).status).toBe(1);
    expect(un(home, ["backup", directory], { UNBLOCK_MACHINE: "elsewhere" }).status).toBe(1);
    const link = NodePath.join(space, "data/link");
    NodeFS.symlinkSync(home, link);
    expect(un(home, ["backup", directory]).status).toBe(1);
    expect(NodeFS.existsSync(directory)).toBe(false);
    NodeFS.unlinkSync(link);
    const named = NodePath.join(home, "spaces", "studio");
    NodeFS.renameSync(space, named);
    NodeFS.mkdirSync(NodePath.join(named, "identity"));
    NodeFS.writeFileSync(NodePath.join(named, "identity/kernel.key"), "private key");
    expect(un(home, ["backup", directory, "--space", "studio"]).status).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(directory, "space/identity"))).toBe(false);
    expect(un(home, ["restore", directory]).stderr).toContain("--space studio");
    const original = NodePath.join(home, "original");
    NodeFS.renameSync(named, original);
    const database = NodePath.join(original, "data.db");
    const before = NodeFS.readFileSync(database);
    const payload = NodePath.join(directory, "space/data.db");
    NodeFS.truncateSync(payload, 0);
    const restore = ["restore", directory, "--space", "studio"];
    expect(un(home, restore).stderr).toContain("checksum");
    NodeFS.unlinkSync(payload);
    NodeFS.symlinkSync(database, payload);
    expect(un(home, restore).status).toBe(1);
    expect(NodeFS.existsSync(named)).toBe(false);
    expect(NodeFS.readFileSync(database)).toEqual(before);
    expect(NodeFS.readdirSync(NodePath.dirname(space))).toEqual([".locks"]);
  } finally {
    await kernel.stop();
  }
});

it("checkpoints workflows.sqlite WAL without copying -shm and rejects corrupt workflows.sqlite", async () => {
  const kernel = await start("backup-workflows-");
  const { home } = kernel;
  const space = NodePath.join(home, "spaces", "default");
  const snapshot = NodePath.join(home, "snapshot");
  const corruptSnapshot = NodePath.join(home, "corrupt-snapshot");
  const freshHome = NodePath.join(home, "fresh-home");
  const corruptRestoreHome = NodePath.join(home, "corrupt-restore-home");
  try {
    expect(un(home, ["stop"]).status).toBe(0);
    const workflowsDir = NodePath.join(space, "data", "workflows");
    NodeFS.mkdirSync(workflowsDir, { recursive: true });
    const workflowsDb = NodePath.join(workflowsDir, "workflows.sqlite");
    const db = new DatabaseSync(workflowsDb);
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe AS SELECT 'wf-ok' AS value");
      const backup = un(home, ["backup", snapshot]);
      expect(backup.status, backup.stderr).toBe(0);
      expect(NodeFS.readdirSync(NodePath.join(snapshot, "space/data/workflows"))).toEqual([
        "workflows.sqlite",
      ]);
    } finally {
      db.close();
    }

    NodeFS.writeFileSync(
      NodePath.join(snapshot, "space/data/workflows/workflows.sqlite-shm"),
      "old v1 index",
    );
    updateChecksum(snapshot);
    const restored = un(freshHome, ["restore", snapshot]);
    expect(restored.status, restored.stderr).toBe(0);
    expect(NodeFS.readdirSync(NodePath.join(freshHome, "spaces/default/data/workflows"))).toEqual([
      "workflows.sqlite",
    ]);
    const copy = new DatabaseSync(
      NodePath.join(freshHome, "spaces/default/data/workflows/workflows.sqlite"),
      { readOnly: true },
    );
    try {
      expect(copy.prepare("SELECT value FROM probe").get()?.value).toBe("wf-ok");
    } finally {
      copy.close();
    }

    NodeFS.writeFileSync(workflowsDb, "corrupt workflow database");
    const badBackup = un(home, ["backup", corruptSnapshot]);
    expect(badBackup.status).toBe(1);
    expect(badBackup.stderr).toContain("workflows.sqlite");
    expect(NodeFS.existsSync(corruptSnapshot)).toBe(false);

    NodeFS.writeFileSync(
      NodePath.join(snapshot, "space/data/workflows/workflows.sqlite"),
      "corrupt workflow database",
    );
    updateChecksum(snapshot);
    const badRestore = un(corruptRestoreHome, ["restore", snapshot]);
    expect(badRestore.status).toBe(1);
    expect(badRestore.stderr).toContain("workflows.sqlite");
    expect(NodeFS.existsSync(NodePath.join(corruptRestoreHome, "spaces/default"))).toBe(false);
  } finally {
    await kernel.stop();
  }
});

it("rejects absent spaces, unexpected lock files and missing backup payloads without leaving ghost locks", async () => {
  const kernel = await start("backup-safety-");
  const { home } = kernel;
  const ghostHome = NodePath.join(home, "ghost-home");
  const freshHome = NodePath.join(home, "fresh-home");
  const lockHome = NodePath.join(home, "lock-home");
  const missingPayloadHome = NodePath.join(home, "missing-payload-home");
  const snapshot = NodePath.join(home, "snapshot");
  const lockSnapshot = NodePath.join(home, "lock-snapshot");
  const incompleteSnapshot = NodePath.join(home, "incomplete-snapshot");
  try {
    const missingSpace = un(ghostHome, ["backup", snapshot, "--space", "ghost"]);
    expect(missingSpace.status).toBe(1);
    expect(missingSpace.stderr).toContain('Space "ghost" does not exist');
    expect(NodeFS.existsSync(NodePath.join(ghostHome, "spaces"))).toBe(false);

    const missingBackup = un(freshHome, ["restore", NodePath.join(home, "no-such-backup")]);
    expect(missingBackup.status).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(freshHome, "spaces"))).toBe(false);

    expect(un(home, ["stop"]).status).toBe(0);
    expect(un(home, ["backup", snapshot]).status).toBe(0);

    const wrongSpace = un(freshHome, ["restore", snapshot, "--space", "studio"]);
    expect(wrongSpace.status).toBe(1);
    expect(wrongSpace.stderr).toContain("--space default");
    expect(NodeFS.existsSync(NodePath.join(freshHome, "spaces"))).toBe(false);

    NodeFS.cpSync(snapshot, lockSnapshot, { recursive: true });
    NodeFS.chmodSync(lockSnapshot, 0o700);
    NodeFS.writeFileSync(NodePath.join(lockSnapshot, "space/desktop-drafts.lock"), "", {
      mode: 0o600,
    });
    const lockedRestore = un(lockHome, ["restore", lockSnapshot]);
    expect(lockedRestore.status).toBe(1);
    expect(lockedRestore.stderr).toContain("Unexpected files");
    expect(NodeFS.existsSync(NodePath.join(lockHome, "spaces"))).toBe(false);

    NodeFS.mkdirSync(incompleteSnapshot, { mode: 0o700 });
    NodeFS.copyFileSync(
      NodePath.join(snapshot, "manifest.json"),
      NodePath.join(incompleteSnapshot, "manifest.json"),
    );
    const missingPayload = un(missingPayloadHome, ["restore", incompleteSnapshot]);
    expect(missingPayload.status).toBe(1);
    expect(missingPayload.stderr).toContain("Missing space data");
    expect(NodeFS.existsSync(NodePath.join(missingPayloadHome, "spaces"))).toBe(false);
    NodeFS.symlinkSync(
      NodePath.join(snapshot, "space"),
      NodePath.join(incompleteSnapshot, "space"),
    );
    expect(un(missingPayloadHome, ["restore", incompleteSnapshot]).status).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(missingPayloadHome, "spaces"))).toBe(false);
  } finally {
    await kernel.stop();
  }
});
