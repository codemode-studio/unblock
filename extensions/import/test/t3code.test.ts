import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { T3CodeSource } from "../src/t3code.ts";

const tempDirs: Array<string> = [];

const makeTempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-import-test-"));
  tempDirs.push(dir);
  return dir;
};

const sha256 = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const createSyntheticT3Db = (dir: string, projectFolder: string) => {
  const dbPath = NodePath.join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      pinned_at TEXT,
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_turn_item_positions (
      thread_id TEXT NOT NULL,
      turn_item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (thread_id, turn_item_id)
    );
    CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule_json TEXT NOT NULL,
      project_id TEXT NOT NULL,
      workspace_strategy_json TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj-unblock",
    "Unblock",
    projectFolder,
    "2026-12-01T10:00:00Z",
    "2026-12-01T10:00:00Z",
    null,
  );
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj-gone",
    "Gone Project",
    NodePath.join(dir, "missing"),
    null,
    "2026-12-02T10:00:00Z",
    null,
  );

  // Active pinned thread
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "thr-active",
    "proj-unblock",
    "Ship import slice",
    "claude",
    "auto-accept-edits",
    "default",
    "provider-live-session-ignored",
    "2026-12-10T10:00:00Z",
    "2026-12-10T11:00:00Z",
    null,
    null,
    JSON.stringify({
      pinnedAt: "2026-12-10T10:30:00Z",
      modelSelection: { instanceId: "scripted", model: "scripted-1" },
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thr-active" },
    }),
  );

  // Archived thread -> must come over as settled: true
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "thr-archived",
    "proj-unblock",
    "Old refactor",
    "claude",
    "full-access",
    "default",
    null,
    "2026-12-09T10:00:00Z",
    "2026-12-09T11:00:00Z",
    "2026-12-09T12:00:00Z",
    null,
    JSON.stringify({
      archivedAt: "2026-12-09T12:00:00Z",
      modelSelection: { instanceId: "scripted", model: "scripted-1" },
    }),
  );

  // Subagent thread -> must be skipped
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "thr-subagent",
    "proj-unblock",
    "Subagent worker",
    "claude",
    "auto-accept-edits",
    "default",
    null,
    "2026-12-10T10:05:00Z",
    "2026-12-10T10:06:00Z",
    null,
    null,
    JSON.stringify({
      lineage: {
        parentThreadId: "thr-active",
        relationshipToParent: "subagent",
        rootThreadId: "thr-active",
      },
    }),
  );

  // Turn items: user message, tool call (skipped!), assistant reply, ordered by positions
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "item-1",
    "thr-active",
    1,
    "user_message",
    "completed",
    "2026-12-10T10:01:00Z",
    JSON.stringify({ text: "Audit the importer.", completedAt: "2026-12-10T10:01:00Z" }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "item-tool",
    "thr-active",
    2,
    "command_execution",
    "completed",
    "2026-12-10T10:02:00Z",
    JSON.stringify({ command: "git status" }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "item-2",
    "thr-active",
    3,
    "assistant_message",
    "completed",
    "2026-12-10T10:03:00Z",
    JSON.stringify({ text: "Everything is read-only.", completedAt: "2026-12-10T10:03:00Z" }),
  );
  db.prepare("INSERT INTO orchestration_v2_turn_item_positions VALUES (?, ?, ?)").run(
    "thr-active",
    "item-1",
    10,
  );
  db.prepare("INSERT INTO orchestration_v2_turn_item_positions VALUES (?, ?, ?)").run(
    "thr-active",
    "item-tool",
    20,
  );
  db.prepare("INSERT INTO orchestration_v2_turn_item_positions VALUES (?, ?, ?)").run(
    "thr-active",
    "item-2",
    30,
  );

  // Scheduled task
  db.prepare("INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "task-daily",
    "Daily check",
    "Run status check.",
    1,
    JSON.stringify({ type: "interval", everyMs: 3_600_000 }),
    "proj-unblock",
    JSON.stringify({ type: "worktree" }),
    JSON.stringify({ instanceId: "scripted", model: "scripted-1" }),
    "auto-accept-edits",
    "2026-12-10T08:00:00Z",
  );

  db.close();
  return dbPath;
};

describe("t3code import source", () => {
  it("reads projects, root threads, messages (omitting tools), archived-as-settled and schedules strictly read-only", async () => {
    const dir = makeTempDir();
    const projectFolder = NodePath.join(dir, "unblock");
    NodeFS.mkdirSync(projectFolder, { recursive: true });
    const dbPath = createSyntheticT3Db(dir, projectFolder);
    const beforeHash = sha256(dbPath);

    const preview = await Effect.runPromise(T3CodeSource.implementation.inspect({ from: dir }));
    const payload = await Effect.runPromise(T3CodeSource.implementation.read({ from: dbPath }));
    const afterHash = sha256(dbPath);

    expect(afterHash).toBe(beforeHash);
    expect(preview.projects).toEqual([
      {
        sourceId: "proj-unblock",
        title: "Unblock",
        folder: projectFolder,
        pinned: true,
        exists: true,
      },
      {
        sourceId: "proj-gone",
        title: "Gone Project",
        folder: NodePath.join(dir, "missing"),
        pinned: false,
        exists: false,
      },
    ]);
    expect(preview.threads).toEqual([
      {
        sourceId: "thr-archived",
        projectSourceId: "proj-unblock",
        title: "Old refactor",
        modelSelection: { instanceId: "scripted", model: "scripted-1" },
        accessMode: "full-access",
        pinned: false,
        settled: true,
        messageCount: 0,
      },
      {
        sourceId: "thr-active",
        projectSourceId: "proj-unblock",
        title: "Ship import slice",
        modelSelection: { instanceId: "scripted", model: "scripted-1" },
        accessMode: "auto-accept-edits",
        pinned: true,
        settled: false,
        messageCount: 2,
      },
    ]);
    expect(payload.threads.find((t) => t.sourceId === "thr-active")?.messages).toEqual([
      { role: "user", text: "Audit the importer.", createdAt: "2026-12-10T10:01:00Z" },
      { role: "assistant", text: "Everything is read-only.", createdAt: "2026-12-10T10:03:00Z" },
    ]);
    expect(preview.schedules).toEqual([
      {
        sourceId: "task-daily",
        projectSourceId: "proj-unblock",
        title: "Daily check",
        prompt: "Run status check.",
        trigger: { kind: "schedule", everyMinutes: 60 },
        modelSelection: { instanceId: "scripted", model: "scripted-1" },
        accessMode: "auto-accept-edits",
        workspace: "worktree",
      },
    ]);
  });

  it("refuses cleanly when no database exists at the given path", async () => {
    const dir = makeTempDir();
    const error = await Effect.runPromise(
      Effect.flip(
        T3CodeSource.implementation.inspect({ from: NodePath.join(dir, "missing.sqlite") }),
      ),
    );
    expect(error.message).toContain("No T3 Code database found");
  });
});
