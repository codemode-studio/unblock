import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import { invoke, scripted, type ScriptedKernel, start } from "./scripted-kernel.ts";

const main = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));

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
}, 60_000);

it.each([true, false])(
  "keeps user settings and moves restored routines with automations initially enabled = %s",
  async (enabled) => {
    const source = await start("backup-source-");
    try {
      const { home, run } = source;
      const setting = "automations.maxRunning";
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
      if (!enabled)
        await run(invoke("extensions.setEnabled", { id: "automations", enabled: false }));
      const directory = NodePath.join(home, "snapshot");
      expect(un(home, ["stop"]).status).toBe(0);
      const snapshot = un(home, ["backup", directory]);
      expect(snapshot.status, snapshot.stderr).toBe(0);
      const target = await start("backup-target-");
      try {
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
        expect(
          await target.run(invoke("threads.list", { owner: { extension: "bots" } })),
        ).toMatchObject({
          threads: [{ threadId: history }],
        });
        expect(JSON.parse(snapshot.stdout)).toMatchObject({
          excluded: ["userSettings", "userSecrets"],
        });
      } finally {
        await target.stop();
      }
    } finally {
      await source.stop();
    }
  },
  60_000,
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
}, 60_000);
