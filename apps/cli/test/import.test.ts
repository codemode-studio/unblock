import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import { DatabaseSync } from "node:sqlite";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke, invokeAs, repository, scripted, why } from "./scripted-kernel.ts";
import { overMcp } from "./stdio-mcp.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures/", import.meta.url));
const SLOW = { timeout: 90_000 };

const BUILT_IN = ["git", "threads", "projects", "automations", "import", "scripted"];
const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];

const sha256 = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

const install = (home: string, fixture: string) => {
  const target = NodePath.join(home, "spaces", "default", "extensions", fixture);
  NodeFS.cpSync(NodePath.join(FIXTURES, fixture, "src"), NodePath.join(target, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(FIXTURES, fixture, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        () => new Map<string, ExtensionStatus>(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((extension) => [extension.id, extension]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const startKernel = async (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `import-${name}-`));
  homes.push(home);
  install(home, "scripted");
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(kernel);
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          KernelClient.layerLocalSocket.pipe(
            Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
          ),
        ),
        Effect.scoped,
      ),
      runOptions(),
    );
  await run(until((all) => BUILT_IN.every((id) => all.get(id)?.state === "active")));
  return { home, run };
};

const buildSourceDb = (home: string, existingFolder: string) => {
  const dbPath = NodePath.join(home, "source-t3.sqlite");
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
    "proj-1",
    "Monodrive",
    existingFolder,
    "2026-12-01T10:00:00Z",
    "2026-12-01T10:00:00Z",
    null,
  );
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj-missing",
    "Missing Repo",
    NodePath.join(home, "does-not-exist"),
    null,
    "2026-12-02T10:00:00Z",
    null,
  );
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "thr-1",
    "proj-1",
    "Imported conversation",
    "scripted",
    "full-access",
    "default",
    "stale-session",
    "2026-12-10T10:00:00Z",
    "2026-12-10T11:00:00Z",
    null,
    null,
    JSON.stringify({
      pinnedAt: "2026-12-10T10:15:00Z",
      modelSelection: scripted,
    }),
  );
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "thr-archived",
    "proj-1",
    "Archived thread",
    "scripted",
    "auto-accept-edits",
    "default",
    null,
    "2026-12-09T10:00:00Z",
    "2026-12-09T11:00:00Z",
    "2026-12-09T12:00:00Z",
    null,
    JSON.stringify({ archivedAt: "2026-12-09T12:00:00Z", modelSelection: scripted }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "m1",
    "thr-1",
    1,
    "user_message",
    "completed",
    "2026-12-10T10:01:00Z",
    JSON.stringify({ text: "Remember our design constraint: read-only source." }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "m2",
    "thr-1",
    2,
    "assistant_message",
    "completed",
    "2026-12-10T10:02:00Z",
    JSON.stringify({ text: "Noted: source database stays untouched." }),
  );
  db.prepare("INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "sched-1",
    "Weekly triage",
    "Check open issues.",
    1,
    JSON.stringify({ type: "interval", everyMs: 3_600_000 }),
    "proj-1",
    JSON.stringify({ type: "worktree" }),
    JSON.stringify(scripted),
    "full-access",
    "2026-12-10T09:00:00Z",
  );
  db.close();
  return dbPath;
};

afterAll(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

const readThread = (threadId: string) =>
  invoke<{
    agentFolder: string;
    projection: {
      thread: { projectId: string; settledAt: string | null; pinnedAt: string | null };
      messages: ReadonlyArray<{ text: string }>;
    };
  }>("threads.get", { threadId });
const converse = (threadId: string, text: string) =>
  Effect.gen(function* () {
    yield* invoke("threads.send", { threadId, text });
    const turn = yield* invoke<{ turn: number; cwd: string; text: string }>("scripted.next-turn", {
      threadId,
    });
    yield* invoke("scripted.complete", { turn: turn.turn });
    yield* invoke("threads.wait", { threadId, timeoutSeconds: 30 });
    return turn;
  });

describe("importing from other apps", () => {
  let kernel: Awaited<ReturnType<typeof startKernel>>;
  let folder: string;
  let dbPath: string;

  beforeAll(async () => {
    kernel = await startKernel("main");
    folder = repository(NodePath.join(kernel.home, "project"));
    dbPath = buildSourceDb(kernel.home, folder);
  }, 60_000);

  it(
    "previews and imports T3 Code projects, threads (archived as settled), and disabled schedules idempotently, continues imported threads, and survives reload",
    SLOW,
    async () => {
      const hashBefore = sha256(dbPath);

      interface RunResult {
        readonly projects: {
          readonly imported: number;
          readonly existing: number;
          readonly skipped: number;
        };
        readonly threads: {
          readonly imported: number;
          readonly existing: number;
          readonly skipped: number;
        };
        readonly schedules: {
          readonly imported: number;
          readonly existing: number;
          readonly skipped: number;
        };
        readonly threadIds: ReadonlyArray<string>;
        readonly automationIds: ReadonlyArray<string>;
        readonly warnings: ReadonlyArray<string>;
      }

      const result = await kernel.run(
        Effect.gen(function* () {
          const { sources } = yield* invoke<{ sources: ReadonlyArray<{ id: string }> }>(
            "import.sources",
            {},
          );
          const preview = yield* invoke<{
            source: string;
            preview: {
              projects: ReadonlyArray<unknown>;
              threads: ReadonlyArray<unknown>;
              schedules: ReadonlyArray<unknown>;
            };
          }>("import.preview", { source: "t3code", from: dbPath });

          // F4: agents cannot preview or import other apps' local histories.
          const refusedPreview = yield* why(
            invokeAs({ who: "agent", level: "read-only" }, "import.preview", {
              source: "t3code",
              from: dbPath,
            }),
          );
          const refusedRun = yield* why(
            invokeAs({ who: "agent", level: "auto-accept-edits" }, "import.run", {
              source: "t3code",
              from: dbPath,
              fallbackModel: scripted,
            }),
          );

          // Caller at auto-accept-edits caps imported full-access threads/schedules!
          const first = yield* invokeAs<RunResult>(
            { who: "person", level: "auto-accept-edits" },
            "import.run",
            { source: "t3code", from: dbPath, fallbackModel: scripted },
          );
          // F14: renaming an existing project is preserved across reimport.
          const { projects: listedAfterFirst } = yield* invoke<{
            projects: ReadonlyArray<{ id: string; workspaceRoot: string; title: string }>;
          }>("projects.list", {});
          const importedProject = listedAfterFirst.find((p) => p.workspaceRoot === folder)!;
          yield* invoke("projects.update", {
            projectId: importedProject.id,
            title: "Custom Local Title",
          });
          const second = yield* invokeAs<RunResult>(
            { who: "person", level: "auto-accept-edits" },
            "import.run",
            { source: "t3code", from: dbPath, fallbackModel: scripted },
          );
          const { project: afterSecond } = yield* invoke<{
            project: { id: string; title: string };
          }>("projects.get", { projectId: importedProject.id });

          const activeThreadId = first.threadIds[1]!;
          const archivedThreadId = first.threadIds[0]!;

          const activeDetail = yield* invoke<{
            projection: {
              thread: {
                title: string;
                runtimeMode: string;
                pinnedAt: string | null;
                settledOverride: string | null;
              };
              messages: ReadonlyArray<{ role: string; text: string }>;
            };
          }>("threads.get", { threadId: activeThreadId });
          const archivedDetail = yield* invoke<{
            projection: {
              thread: { title: string; settledOverride: string | null; settledAt: string | null };
            };
          }>("threads.get", { threadId: archivedThreadId });

          // Imported schedule stays off (enabled: false) and capped at auto-accept-edits.
          const { automation } = yield* invoke<{
            automation: { name: string; enabled: boolean; accessMode: string };
          }>("automations.get", { automationId: first.automationIds[0] });

          // Continuing an imported thread starts a fresh session seeded with the imported history!
          yield* invoke("threads.send", {
            threadId: activeThreadId,
            text: "Continue from the imported history.",
          });
          const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
            threadId: activeThreadId,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          yield* invoke("threads.wait", { threadId: activeThreadId, timeoutSeconds: 30 });

          const unknownSource = yield* why(invoke("import.preview", { source: "nope" }));

          return {
            sources: sources.map((s) => s.id),
            previewCounts: {
              projects: preview.preview.projects.length,
              threads: preview.preview.threads.length,
              schedules: preview.preview.schedules.length,
            },
            first,
            second,
            activeThread: activeDetail.projection.thread,
            activeMessages: activeDetail.projection.messages.map((m) => ({
              role: m.role,
              text: m.text,
            })),
            archivedThread: archivedDetail.projection.thread,
            automation,
            continuedTurnText: turn.text,
            unknownSource,
            refusedPreview,
            refusedRun,
            preservedTitle: afterSecond.title,
          };
        }),
      );

      expect(result.refusedPreview).toContain("import.preview");
      expect(result.refusedRun).toContain("import.run");
      expect(result.preservedTitle).toBe("Custom Local Title");
      expect(sha256(dbPath)).toBe(hashBefore);
      expect(result.sources).toContain("t3code");
      expect(result.previewCounts).toEqual({ projects: 2, threads: 2, schedules: 1 });
      expect(result.first.projects).toEqual({ imported: 1, existing: 0, skipped: 1 });
      expect(result.first.threads).toEqual({ imported: 2, existing: 0, skipped: 0 });
      expect(result.first.schedules).toEqual({ imported: 1, existing: 0, skipped: 0 });
      expect(result.second.projects).toEqual({ imported: 0, existing: 1, skipped: 1 });
      expect(result.second.threads).toEqual({ imported: 0, existing: 2, skipped: 0 });
      expect(result.second.schedules).toEqual({ imported: 0, existing: 1, skipped: 0 });
      expect(result.second.threadIds).toEqual(result.first.threadIds);
      expect(result.second.automationIds).toEqual(result.first.automationIds);
      expect(result.activeThread).toMatchObject({
        title: "Imported conversation",
        runtimeMode: "auto-accept-edits",
      });
      expect(result.activeThread.pinnedAt).not.toBeNull();
      expect(result.archivedThread.settledAt).not.toBeNull();
      expect(result.activeMessages).toEqual([
        { role: "user", text: "Remember our design constraint: read-only source." },
        { role: "assistant", text: "Noted: source database stays untouched." },
      ]);
      expect(result.automation).toMatchObject({
        name: "Weekly triage",
        enabled: false,
        accessMode: "auto-accept-edits",
      });
      expect(result.continuedTurnText).toContain("Continue from the imported history.");
      expect(result.unknownSource).toContain("There is no import source named nope.");

      // MCP access: import_sources is listed, while import_preview and import_run are withheld from agents.
      const mcpTools = (await overMcp(
        kernel.home,
        (req) => req("tools/list", {}),
        "full-access",
      )) as { tools: ReadonlyArray<{ name: string }> };
      const toolNames = mcpTools.tools.map((t) => t.name);
      expect(toolNames).toContain("import_sources");
      expect(toolNames).not.toContain("import_preview");
      expect(toolNames).not.toContain("import_run");

      const mcpSources = (await overMcp(
        kernel.home,
        (req) => req("tools/call", { name: "import_sources", arguments: {} }),
        "read-only",
      )) as { content: ReadonlyArray<{ text: string }> };
      expect(
        JSON.parse(mcpSources.content[0]!.text).sources.map((s: { id: string }) => s.id),
      ).toContain("t3code");

      // Disable via space override -> import.* disappears; restore -> comes back.
      const override = NodePath.join(kernel.home, "spaces", "default", "extensions", "import");
      NodeFS.mkdirSync(NodePath.join(override, "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(override, "src", "index.ts"),
        'import { Extension } from "@unblock/sdk";\nimport * as Effect from "effect/Effect";\n\nexport default Extension.make({ activate: Effect.void });\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(override, "extension.json"),
        JSON.stringify({ name: "Import, turned off", version: "0.1.0" }),
      );
      const offCommands = await kernel.run(
        Effect.gen(function* () {
          yield* until((all) => all.get("import")?.name === "Import, turned off");
          const client = yield* KernelClient.KernelClient;
          return (yield* client["command.list"]()).filter(({ id }) => id.startsWith("import."));
        }),
      );
      expect(offCommands).toEqual([]);

      NodeFS.rmSync(override, { recursive: true });
      const backSources = await kernel.run(
        Effect.gen(function* () {
          yield* until((all) => all.get("import")?.name === "Import");
          return yield* invoke<{ sources: ReadonlyArray<{ id: string }> }>("import.sources", {});
        }),
      );
      expect(backSources.sources.map((s) => s.id)).toContain("t3code");
      expect(backSources.sources.map((s) => s.id)).toContain("claude-code");
      expect(backSources.sources.map((s) => s.id)).toContain("codex");

      // Import synthetic Claude Code and Codex JSONL histories idempotently.
      const claudeDir = NodePath.join(kernel.home, "fake-claude-history", "projects", "repo");
      NodeFS.mkdirSync(claudeDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(claudeDir, "claude-s1.jsonl"),
        [
          JSON.stringify({
            type: "user",
            sessionId: "claude-s1",
            cwd: folder,
            timestamp: "2026-12-11T10:00:00Z",
            message: { role: "user", content: "Review Claude session" },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: "claude-s1",
            cwd: folder,
            timestamp: "2026-12-11T10:01:00Z",
            message: { role: "assistant", model: "claude-sonnet-4-6", content: "Looks good." },
          }),
        ].join("\n") + "\n",
      );
      const codexDir = NodePath.join(
        kernel.home,
        "fake-codex-history",
        "sessions",
        "2026",
        "12",
        "11",
      );
      NodeFS.mkdirSync(codexDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(codexDir, "rollout-1.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-12-11T11:00:00Z",
            type: "session_meta",
            payload: { id: "codex-s1", cwd: folder },
          }),
          JSON.stringify({
            timestamp: "2026-12-11T11:01:00Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Review Codex rollout" }],
            },
          }),
          JSON.stringify({
            timestamp: "2026-12-11T11:02:00Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Verified rollout." }],
            },
          }),
        ].join("\n") + "\n",
      );

      const agentImports = await kernel.run(
        Effect.gen(function* () {
          const c1 = yield* invoke<RunResult>("import.run", {
            source: "claude-code",
            from: NodePath.join(kernel.home, "fake-claude-history"),
            fallbackModel: scripted,
          });
          const c2 = yield* invoke<RunResult>("import.run", {
            source: "claude-code",
            from: NodePath.join(kernel.home, "fake-claude-history"),
            fallbackModel: scripted,
          });
          const x1 = yield* invoke<RunResult>("import.run", {
            source: "codex",
            from: NodePath.join(kernel.home, "fake-codex-history"),
            fallbackModel: scripted,
          });
          const x2 = yield* invoke<RunResult>("import.run", {
            source: "codex",
            from: NodePath.join(kernel.home, "fake-codex-history"),
            fallbackModel: scripted,
          });
          return { c1, c2, x1, x2 };
        }),
      );
      expect(agentImports.c1.threads).toEqual({ imported: 1, existing: 0, skipped: 0 });
      expect(agentImports.c2.threads).toEqual({ imported: 0, existing: 1, skipped: 0 });
      expect(agentImports.c2.threadIds).toEqual(agentImports.c1.threadIds);
      expect(agentImports.x1.threads).toEqual({ imported: 1, existing: 0, skipped: 0 });
      expect(agentImports.x2.threads).toEqual({ imported: 0, existing: 1, skipped: 0 });
      expect(agentImports.x2.threadIds).toEqual(agentImports.x1.threadIds);
    },
  );

  it(
    "imports T3 Code threads without a project into No project, and moves there those an earlier import made a project of",
    SLOW,
    async () => {
      const base = NodePath.join(kernel.home, "t3");
      const scratch = NodePath.join(base, "scratch");
      const userdata = NodePath.join(base, "userdata");
      NodeFS.mkdirSync(scratch, { recursive: true });
      NodeFS.mkdirSync(userdata);
      const outside = buildSourceDb(base, scratch);
      const source = new DatabaseSync(outside);
      source.exec(`
        UPDATE orchestration_v2_projection_threads SET thread_id = 'loose-' || thread_id;
        UPDATE orchestration_v2_projection_turn_items SET thread_id = 'loose-' || thread_id;
        UPDATE scheduled_tasks SET task_id = 'loose-' || task_id;
        UPDATE projection_projects SET title = 'Studio Mac' WHERE project_id = 'proj-1';
      `);
      source.close();
      const recognized = NodePath.join(userdata, "statev2.sqlite");
      NodeFS.copyFileSync(outside, recognized);

      interface Imported {
        readonly projects: { readonly imported: number; readonly existing: number };
        readonly threads: { readonly imported: number; readonly existing: number };
        readonly threadIds: ReadonlyArray<string>;
        readonly warnings: ReadonlyArray<string>;
      }
      const run = (from: string) =>
        invoke<Imported>("import.run", { source: "t3code", from, includeSchedules: false });
      const titles = Effect.map(
        invoke<{ projects: ReadonlyArray<{ title: string }> }>("projects.list", {}),
        ({ projects }) => projects.map(({ title }) => title),
      );
      const result = await kernel.run(
        Effect.gen(function* () {
          const earlier = yield* run(outside);
          const before = yield* titles;
          const [archivedId, activeId] = earlier.threadIds;
          const there = yield* converse(activeId!, "Carry on in the old project.");
          const again = yield* run(recognized);
          const after = yield* titles;
          const active = yield* readThread(activeId!);
          const archived = yield* readThread(archivedId!);
          const here = yield* converse(activeId!, "Carry on without a project.");
          const rows = new DatabaseSync(recognized);
          rows.exec(`
            UPDATE orchestration_v2_projection_threads SET thread_id = 'fresh-' || thread_id;
            UPDATE orchestration_v2_projection_turn_items SET thread_id = 'fresh-' || thread_id;
          `);
          rows.close();
          const fresh = yield* invoke<Imported>("import.run", {
            source: "t3code",
            from: recognized,
          });
          return {
            earlier,
            before,
            there,
            again,
            after,
            active,
            archived,
            here,
            fresh,
            freshThread: yield* readThread(fresh.threadIds[1]!),
            finally: yield* titles,
          };
        }),
      );

      expect(result.before).toContain("Studio Mac");
      expect(result.there.cwd).toBe(NodeFS.realpathSync(scratch));
      expect(result.after).not.toContain("Studio Mac");
      expect(result.again.threads).toMatchObject({ imported: 0, existing: 2 });
      expect(result.again.threadIds).toEqual(result.earlier.threadIds);
      expect(result.active.projection.thread.projectId).toBe("project:scratch");
      expect(result.active.projection.thread.pinnedAt).not.toBeNull();
      expect(result.active.projection.messages.map(({ text }) => text)).toContain(
        "Noted: source database stays untouched.",
      );
      expect(result.archived.projection.thread).toMatchObject({
        projectId: "project:scratch",
        settledAt: expect.any(String),
      });
      expect(result.archived.agentFolder).not.toBe(result.active.agentFolder);
      expect(result.here.cwd).toBe(NodeFS.realpathSync(result.active.agentFolder));
      expect(result.here.cwd).not.toContain(NodeFS.realpathSync(base));

      expect(result.fresh.threads).toMatchObject({ imported: 2, existing: 0 });
      expect(result.fresh.warnings).toContainEqual(expect.stringContaining("Weekly triage"));
      expect(result.freshThread.projection.thread.projectId).toBe("project:scratch");
      expect(result.finally).toEqual(result.after);
    },
  );

  it(
    "keeps syncing a T3 Code source: new threads and finished messages arrive until a thread runs here",
    SLOW,
    async () => {
      const sourceDir = NodePath.join(kernel.home, "synced-source");
      NodeFS.mkdirSync(sourceDir, { recursive: true });
      const syncPath = buildSourceDb(
        sourceDir,
        repository(NodePath.join(kernel.home, "synced-project")),
      );
      const source = new DatabaseSync(syncPath);
      for (const table of [
        "orchestration_v2_projection_threads",
        "orchestration_v2_projection_turn_items",
      ]) {
        source.exec(`UPDATE ${table} SET thread_id = 'sync-' || thread_id`);
      }
      source.exec("UPDATE scheduled_tasks SET task_id = 'sync-' || task_id");
      const item = source.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const finish = source.prepare(
        "UPDATE orchestration_v2_projection_turn_items SET status = 'completed', payload_json = ? WHERE turn_item_id = ?",
      );

      interface Synced {
        readonly threads: { readonly imported: number; readonly existing: number };
        readonly messagesAppended: number;
        readonly threadIds: ReadonlyArray<string>;
      }
      interface Thread {
        readonly projection: {
          readonly thread: { readonly settledAt: string | null };
          readonly messages: ReadonlyArray<{ readonly text: string }>;
        };
      }
      const texts = (detail: Thread) => detail.projection.messages.map((m) => m.text);
      const sync = { source: "t3code", from: syncPath };

      const result = await kernel.run(
        Effect.gen(function* () {
          const refused = yield* why(
            invokeAs({ who: "agent", level: "full-access" }, "import.keepSyncing", {
              ...sync,
              enabled: true,
            }),
          );
          const started = yield* invoke<{ syncing: boolean; result: Synced }>(
            "import.keepSyncing",
            { ...sync, enabled: true },
          );
          const [archivedId, activeId] = started.result.threadIds;
          const listed = yield* invoke<{
            syncs: ReadonlyArray<{ source: string; from?: string }>;
          }>("import.syncs", {});

          item.run(
            "s3",
            "sync-thr-1",
            3,
            "user_message",
            "completed",
            "2026-12-10T10:03:00Z",
            JSON.stringify({ text: "Next step?" }),
          );
          item.run(
            "s4",
            "sync-thr-1",
            4,
            "assistant_message",
            "running",
            "2026-12-10T10:04:00Z",
            JSON.stringify({ text: "Half a rep" }),
          );
          item.run(
            "s5",
            "sync-thr-archived",
            1,
            "user_message",
            "completed",
            "2026-12-10T10:05:00Z",
            JSON.stringify({ text: "Late note on an archived thread." }),
          );
          source
            .prepare(
              "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              "sync-thr-new",
              "proj-1",
              "Started later",
              "scripted",
              "auto",
              "default",
              null,
              "2026-12-11T10:00:00Z",
              "2026-12-11T10:00:00Z",
              null,
              null,
              JSON.stringify({ modelSelection: scripted }),
            );
          const appended = yield* invoke<Synced>("import.run", sync);
          const whileStreaming = yield* invoke<Thread>("threads.get", { threadId: activeId });
          const archived = yield* invoke<Thread>("threads.get", { threadId: archivedId });

          finish.run(JSON.stringify({ text: "Here is the whole reply." }), "s4");
          const finished = yield* invoke<Synced>("import.run", sync);
          const afterFinish = yield* invoke<Thread>("threads.get", { threadId: activeId });

          yield* invoke("threads.send", { threadId: activeId, text: "Taking it from here." });
          const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
            threadId: activeId,
          });
          yield* invoke("scripted.complete", { turn: turn.turn });
          yield* invoke("threads.wait", { threadId: activeId, timeoutSeconds: 30 });
          item.run(
            "s6",
            "sync-thr-1",
            5,
            "user_message",
            "completed",
            "2026-12-10T10:06:00Z",
            JSON.stringify({ text: "Said in T3 Code after the handover." }),
          );
          const diverged = yield* invoke<Synced>("import.run", sync);
          const afterRun = yield* invoke<Thread>("threads.get", { threadId: activeId });

          const stopped = yield* invoke<{ syncing: boolean }>("import.keepSyncing", {
            source: "t3code",
            enabled: false,
          });
          const listedAfterStop = yield* invoke<{ syncs: ReadonlyArray<unknown> }>(
            "import.syncs",
            {},
          );
          return {
            refused,
            started,
            listed: listed.syncs,
            appended,
            whileStreaming: texts(whileStreaming),
            archived,
            finished,
            afterFinish: texts(afterFinish),
            diverged,
            afterRun: texts(afterRun),
            firstRunPrompt: turn.text,
            stopped,
            listedAfterStop: listedAfterStop.syncs,
          };
        }),
      );
      source.close();

      expect(result.refused).toContain("import.keepSyncing");
      expect(result.started.syncing).toBe(true);
      expect(result.started.result.threads).toMatchObject({ imported: 2 });
      expect(result.listed).toEqual([
        {
          source: "t3code",
          from: syncPath,
          startedAt: expect.any(Number),
          lastSyncedAt: expect.any(Number),
        },
      ]);
      expect(result.appended.threads).toMatchObject({ imported: 1, existing: 2 });
      expect(result.appended.messagesAppended).toBe(2);
      expect(result.whileStreaming).toEqual([
        "Remember our design constraint: read-only source.",
        "Noted: source database stays untouched.",
        "Next step?",
      ]);
      expect(texts(result.archived)).toEqual(["Late note on an archived thread."]);
      expect(result.archived.projection.thread.settledAt).not.toBeNull();
      expect(result.finished.messagesAppended).toBe(1);
      expect(result.afterFinish.at(-1)).toBe("Here is the whole reply.");
      expect(result.diverged.messagesAppended).toBe(0);
      expect(result.afterRun).not.toContain("Said in T3 Code after the handover.");
      expect(result.afterRun).toContain("Taking it from here.");
      expect(result.firstRunPrompt).toContain("Here is the whole reply.");
      expect(result.stopped.syncing).toBe(false);
      expect(result.listedAfterStop).toEqual([]);
    },
  );
});
