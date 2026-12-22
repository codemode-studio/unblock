import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as KernelClient from "@unblock/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { gitIn, invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };

interface Project {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly pinnedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly defaultThreadEnvMode?: string | null;
}

let kernel: Awaited<ReturnType<typeof start>>;
const work = () => `${kernel.home}-work`;
const at = (...parts: Array<string>) => NodePath.join(work(), ...parts);

beforeAll(async () => {
  kernel = await start("projects-");
  NodeFS.mkdirSync(work());
});

afterAll(async () => {
  await kernel.stop();
  NodeFS.rmSync(work(), { recursive: true, force: true });
});

const list = () =>
  Effect.map(
    invoke<{ projects: ReadonlyArray<Project> }>("projects.list", {}),
    ({ projects }) => projects,
  );

describe("projects", () => {
  it(
    "adds a folder once, shares it with threads started there, and changes, pins and removes it",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const folder = repository(at("monodrive"));
          NodeFS.mkdirSync(at("vorea"));
          const added = yield* invoke<{ project: Project }>("projects.add", {
            folder: `${folder}/../monodrive`,
            title: "Monodrive",
          });
          const again = yield* invoke<{ project: Project }>("projects.add", { folder });
          const other = yield* invoke<{ project: Project }>("projects.add", {
            folder: at("vorea"),
          });
          const thread = yield* invoke<{ threadId: string }>("threads.create", {
            folder,
            modelSelection: scripted,
            accessMode: "full-access",
            workspace: { type: "folder" },
          });
          const read = yield* invoke<{ projection: { thread: { projectId: string } } }>(
            "threads.get",
            {
              threadId: thread.threadId,
            },
          );
          const pinned = yield* invoke<{ project: Project }>("projects.update", {
            projectId: other.project.id,
            pinned: true,
            defaultThreadEnvMode: "worktree",
          });
          const ordered = yield* list();
          yield* invoke("threads.settle", { threadId: thread.threadId });
          const details = yield* invoke<{
            threadCount: number;
            checkouts: ReadonlyArray<{ path: string }>;
          }>("projects.get", {
            projectId: added.project.id,
          });
          const keptWhileThreads = yield* why(
            invoke("projects.remove", { projectId: added.project.id }),
          );
          yield* invoke("threads.delete", { threadId: thread.threadId });
          const removed = yield* invoke<{ removed: boolean }>("projects.remove", {
            projectId: added.project.id,
          });
          return {
            folder,
            added,
            again,
            other,
            projectOfThread: read.projection.thread.projectId,
            pinned,
            ordered,
            keptWhileThreads,
            details,
            removed,
            afterRemoval: yield* list(),
            notAFolder: yield* why(invoke("projects.add", { folder: at("nowhere") })),
            relative: yield* why(invoke("projects.add", { folder: "monodrive" })),
          };
        }),
      );
      expect(result.added.project).toMatchObject({
        title: "Monodrive",
        workspaceRoot: NodeFS.realpathSync(result.folder),
      });
      expect(result.again.project.id).toBe(result.added.project.id);
      expect(result.projectOfThread).toBe(result.added.project.id);
      expect(result.details.threadCount).toBe(1);
      expect(result.details.checkouts.map((entry) => entry.path)).toEqual([
        NodeFS.realpathSync(result.folder),
      ]);
      expect(result.pinned.project).toMatchObject({
        pinnedAt: expect.any(String),
        defaultThreadEnvMode: "worktree",
      });
      expect(result.ordered.map((project) => project.id)).toEqual([
        result.other.project.id,
        result.added.project.id,
      ]);
      expect(result.keptWhileThreads).toContain("threads.delete");
      expect(NodeFS.existsSync(result.folder)).toBe(true);
      expect(result.removed.removed).toBe(true);
      expect(result.afterRemoval.map((project) => project.id)).toEqual([result.other.project.id]);
      expect(result.notAFolder).toContain("There is no folder");
      expect(result.relative).toContain("absolute path");
    },
  );

  it("lists a project an earlier version archived like any other", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const folder = repository(at("archived-before"));
        const { project } = yield* invoke<{ project: Project }>("projects.add", { folder });
        yield* invoke("threads.create", {
          folder,
          modelSelection: scripted,
          accessMode: "full-access",
          workspace: { type: "folder" },
        });
        const when = "2026-12-01T00:00:00.000Z";
        const db = new DatabaseSync(
          NodePath.join(
            kernel.home,
            "spaces",
            "default",
            "data",
            "threads",
            "userdata",
            "statev2.sqlite",
          ),
        );
        db.prepare("UPDATE projection_projects SET archived_at = ? WHERE project_id = ?").run(
          when,
          project.id,
        );
        const stored = () =>
          db
            .prepare("SELECT archived_at FROM projection_projects WHERE project_id = ?")
            .get(project.id);
        const listed = (yield* list()).find((each) => each.id === project.id);
        const recent = yield* invoke<{ recent: ReadonlyArray<{ projectId: string }> }>(
          "threads.browse",
          {},
        );
        const pinned = yield* invoke<{ project: Project }>("projects.update", {
          projectId: project.id,
          pinned: true,
        });
        const kept = stored();
        db.close();
        return { project, listed, recent, pinned, kept, when };
      }),
    );
    expect(result.kept).toEqual({ archived_at: result.when });
    expect(result.listed).toMatchObject({
      title: result.project.title,
      workspaceRoot: result.project.workspaceRoot,
    });
    expect(result.listed).not.toHaveProperty("archivedAt");
    expect(result.pinned.project.pinnedAt).toEqual(expect.any(String));
    expect(result.recent.recent.map((each) => each.projectId)).toContain(result.project.id);
  });

  it("creates a folder with a repository, and refuses a folder that has files", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const created = yield* invoke<{ project: Project; commitError?: string }>(
          "projects.create",
          { folder: at("fsearch"), title: "fsearch" },
        );
        NodeFS.mkdirSync(at("configs"));
        NodeFS.writeFileSync(at("configs", "keep.txt"), "mine\n");
        return {
          created,
          notEmpty: yield* why(invoke("projects.create", { folder: at("configs") })),
        };
      }),
    );
    expect(result.created.commitError).toBeUndefined();
    expect(result.created.project.workspaceRoot).toBe(NodeFS.realpathSync(at("fsearch")));
    expect(gitIn(at("fsearch"), "log", "--format=%s")).toBe("Initial commit");
    expect(result.notEmpty).toContain("not empty");
    expect(NodeFS.readdirSync(at("configs"))).toEqual(["keep.txt"]);
  });

  it(
    "ends a first commit a hook holds, still makes the project, says how to commit by hand and keeps serving",
    SLOW,
    async () => {
      const hooks = at("hooks");
      NodeFS.mkdirSync(hooks);
      const fifo = at("hooks", "waits");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      NodeFS.writeFileSync(
        NodePath.join(hooks, "pre-commit"),
        `#!/bin/sh\ntouch "${hooks}/entered"\nread line < "${fifo}"\n`,
        { mode: 0o755 },
      );
      const count = Number(process.env.GIT_CONFIG_COUNT ?? 0);
      const held = await start("projects-hook-", {
        GIT_CONFIG_COUNT: String(count + 1),
        [`GIT_CONFIG_KEY_${count}`]: "core.hooksPath",
        [`GIT_CONFIG_VALUE_${count}`]: hooks,
      });
      try {
        const result = await held.run(
          Effect.gen(function* () {
            const created = yield* invoke<{ project: Project; commitError?: string }>(
              "projects.create",
              { folder: at("vorea-held") },
            );
            const listed = yield* list();
            return { created, listed: listed.map((project) => project.id) };
          }),
        );
        expect(result.created.commitError).toBe(
          `git commit did not finish within 15 seconds, so the repository has no first commit: commit signing or a hook may be waiting for input. Make it in a terminal with \`git commit --allow-empty -m "Initial commit"\` in ${NodeFS.realpathSync(at("vorea-held"))}.`,
        );
        expect(result.listed).toEqual([result.created.project.id]);
        expect(NodeFS.existsSync(NodePath.join(hooks, "entered"))).toBe(true);
        expect(() =>
          NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
        ).toThrow(expect.objectContaining({ code: "ENXIO" }));
      } finally {
        try {
          NodeFS.closeSync(
            NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
          );
        } catch {}
        await held.stop();
      }
    },
  );

  it(
    "updates a project's faviconPath from an image file inside the project and refuses outside files",
    SLOW,
    async () => {
      const root = repository(at("icon-project"));
      NodeFS.mkdirSync(NodePath.join(root, "assets"), { recursive: true });
      const iconFile = NodePath.join(root, "assets", "logo.png");
      NodeFS.writeFileSync(iconFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const gitIcon = NodePath.join(root, ".git", "logo.png");
      NodeFS.writeFileSync(gitIcon, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const gitLink = NodePath.join(root, "assets", "git-link.png");
      NodeFS.symlinkSync(gitIcon, gitLink);
      const outsideFile = at("outside.png");
      NodeFS.writeFileSync(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const result = await kernel.run(
        Effect.gen(function* () {
          const { project } = yield* invoke<{ project: Project }>("projects.add", { folder: root });
          const fromAbsolute = yield* invoke<{
            project: Project & { faviconPath?: string | null };
          }>("projects.update", {
            projectId: project.id,
            faviconPath: iconFile,
            projectIcon: null,
          });
          const outside = yield* why(
            invoke("projects.update", { projectId: project.id, faviconPath: outsideFile }),
          );
          const insideGit = yield* why(
            invoke("projects.update", { projectId: project.id, faviconPath: ".git/logo.png" }),
          );
          const symlinkToGit = yield* why(
            invoke("projects.update", {
              projectId: project.id,
              faviconPath: "assets/git-link.png",
            }),
          );
          const cleared = yield* invoke<{ project: Project & { faviconPath?: string | null } }>(
            "projects.update",
            { projectId: project.id, faviconPath: null },
          );
          return { fromAbsolute, outside, insideGit, symlinkToGit, cleared };
        }),
      );

      expect(result.fromAbsolute.project.faviconPath).toBe("assets/logo.png");
      expect(result.outside).toContain("inside the project folder");
      expect(result.insideGit).toContain("outside the repository's .git folder");
      expect(result.symlinkToGit).toContain("outside the repository's .git folder");
      expect(result.cleared.project.faviconPath).toBeNull();
    },
  );

  it(
    "shows a project's repository identity, the repositories one folder down and its project file",
    SLOW,
    async () => {
      const root = repository(at("unblock"), {
        ".un/project.json": JSON.stringify({
          scripts: [
            { name: "Install", command: "vp i", runOnWorktreeCreate: true },
            { name: "Clean", command: "rm -rf dist", runOnSettle: true },
            { name: "Lint", command: "vp check" },
          ],
          ignoreRepositories: ["vendor-big"],
        }),
      });
      gitIn(root, "remote", "add", "origin", "https://git.example.invalid/donnes/unblock.git");
      repository(NodePath.join(root, "bot-box"));
      repository(NodePath.join(root, "vendor-big"));
      NodeFS.mkdirSync(NodePath.join(root, "docs"));
      const result = await kernel.run(
        Effect.gen(function* () {
          const { project } = yield* invoke<{ project: Project }>("projects.add", {
            folder: root,
          });
          const folder = at("extra-folder");
          NodeFS.mkdirSync(folder);
          yield* invoke("projects.update", {
            projectId: project.id,
            addedFolders: [{ name: "Extra", path: folder }],
          });
          const duplicate = yield* why(
            invoke("projects.update", {
              projectId: project.id,
              addedFolders: [{ name: "Self", path: root }],
            }),
          );
          expect(duplicate).toContain("already");
          const listed = yield* invoke<{
            projects: ReadonlyArray<{
              id: string;
              repositoryIdentity?: { canonicalKey: string } | null;
            }>;
          }>("projects.list", {});
          const details = yield* invoke<{
            project: { trackedFolders: ReadonlyArray<{ name: string; path: string }> };
            repository: { canonicalKey: string } | null;
            repositories: ReadonlyArray<{ name: string; path: string }>;
            projectFile: unknown;
          }>("projects.get", { projectId: project.id });
          return { ...details, listed: listed.projects.find((entry) => entry.id === project.id) };
        }),
      );
      expect(result.listed?.repositoryIdentity?.canonicalKey).toContain("donnes/unblock");
      expect(result.project.trackedFolders).toEqual([
        { name: "Extra", path: NodeFS.realpathSync(at("extra-folder")) },
      ]);
      expect(result.repository?.canonicalKey).toContain("donnes/unblock");
      expect(result.repositories).toEqual([
        { name: "bot-box", path: NodePath.join(NodeFS.realpathSync(root), "bot-box") },
      ]);
      expect(result.projectFile).toEqual({
        path: NodePath.join(NodeFS.realpathSync(root), ".un", "project.json"),
        setup: [{ name: "Install", command: "vp i" }],
        settle: [{ name: "Clean", command: "rm -rf dist" }],
        ignoreRepositories: ["vendor-big"],
      });
    },
  );

  it(
    "refuses a project file that is not a regular file or is too big, and a pipe as a file, without waiting on them",
    { timeout: 30_000 },
    async () => {
      const fifo = repository(at("monodrive-fifo"));
      NodeFS.mkdirSync(NodePath.join(fifo, ".un"));
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(fifo, ".un", "project.json")]);
      const linked = repository(at("monodrive-link"));
      NodeFS.mkdirSync(NodePath.join(linked, ".un"));
      NodeFS.symlinkSync("/dev/zero", NodePath.join(linked, ".un", "project.json"));
      const big = repository(at("monodrive-big"));
      NodeFS.mkdirSync(NodePath.join(big, ".un"));
      NodeFS.writeFileSync(
        NodePath.join(big, ".un", "project.json"),
        JSON.stringify({ scripts: [], padding: "x".repeat(256 * 1024) }),
      );
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(big, "pipe")]);
      const result = await kernel.run(
        Effect.gen(function* () {
          const errors = yield* Effect.forEach([fifo, linked, big], (folder) =>
            Effect.gen(function* () {
              const { project } = yield* invoke<{ project: Project }>("projects.add", { folder });
              const got = yield* invoke<{ projectFile: { error?: string } | null }>(
                "projects.get",
                { projectId: project.id },
              );
              return got.projectFile?.error;
            }),
          );
          const pipe = yield* why(invoke("projects.readFile", { cwd: big, relativePath: "pipe" }));
          return { errors, pipe };
        }),
      );
      expect(result.pipe).toContain("is not a file");
      expect(result.errors).toEqual([
        "It is not a regular file.",
        "It is not a regular file.",
        "It is larger than 256 KiB.",
      ]);
    },
  );
});

interface Entries {
  readonly entries: ReadonlyArray<{ path: string; kind: string; ignored?: boolean }>;
  readonly truncated: boolean;
}

interface Read {
  readonly relativePath: string;
  readonly byteLength: number;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly contents?: string;
}

describe("a project's files", () => {
  it(
    "lists and searches a repository whose fsmonitor never answers, and ends what git started",
    SLOW,
    async () => {
      const root = repository(at("monodrive-held"), { "src/main.ts": "export const main = 1;\n" });
      const fifo = at("monitor-waits");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      const monitor = at("monitor");
      NodeFS.writeFileSync(monitor, `#!/bin/sh\nread line < "${fifo}"\n`, { mode: 0o755 });
      gitIn(root, "config", "core.fsmonitor", monitor);
      try {
        const result = await kernel.run(
          Effect.gen(function* () {
            yield* invoke("projects.add", { folder: root });
            return {
              listed: yield* invoke<Entries>("projects.listEntries", { cwd: root }),
              found: yield* invoke<Entries>("projects.searchEntries", {
                cwd: root,
                query: "main",
              }),
            };
          }),
        );
        expect(result.listed.entries).toEqual([{ path: "src", kind: "directory" }]);
        expect(result.found.entries).toEqual([{ path: "src/main.ts", kind: "file" }]);
        expect(() =>
          NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
        ).toThrow(expect.objectContaining({ code: "ENXIO" }));
      } finally {
        try {
          NodeFS.closeSync(
            NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
          );
        } catch {}
      }
    },
  );

  it(
    "lists, searches, reads and writes them, leaving out what Git ignores from search",
    SLOW,
    async () => {
      const root = repository(at("bot-box"), {
        ".gitignore": "dist/\n",
        "src/main.ts": "export const main = 1;\n",
        "src/telegram/bot.ts": "export const bot = 2;\n",
        "README.md": "# bot-box\n",
      });
      NodeFS.mkdirSync(NodePath.join(root, "dist"));
      NodeFS.writeFileSync(NodePath.join(root, "dist", "bot.js"), "built\n");
      NodeFS.writeFileSync(NodePath.join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
      NodeFS.writeFileSync(NodePath.join(root, "big.txt"), "a".repeat(1024 * 1024 + 10));
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("projects.add", { folder: root });
          return {
            top: yield* invoke<Entries>("projects.listEntries", { cwd: root }),
            inner: yield* invoke<Entries>("projects.listEntries", {
              cwd: root,
              directoryPath: "src",
            }),
            missingFolder: yield* why(
              invoke("projects.listEntries", { cwd: root, directoryPath: "src/removed" }),
            ),
            found: yield* invoke<Entries>("projects.searchEntries", { cwd: root, query: "bot" }),
            folders: yield* invoke<Entries>("projects.searchEntries", {
              cwd: root,
              query: "tel",
              kind: "directory",
            }),
            capped: yield* invoke<Entries>("projects.searchEntries", {
              cwd: root,
              query: "",
              limit: 2,
            }),
            text: yield* invoke<Read>("projects.readFile", {
              cwd: root,
              relativePath: "src/main.ts",
            }),
            binary: yield* invoke<Read>("projects.readFile", {
              cwd: root,
              relativePath: "logo.png",
            }),
            big: yield* invoke<Read>("projects.readFile", { cwd: root, relativePath: "big.txt" }),
            missing: yield* why(
              invoke("projects.readFile", { cwd: root, relativePath: "nothing.ts" }),
            ),
            written: yield* invoke<{ relativePath: string }>("projects.writeFile", {
              cwd: root,
              relativePath: "src/new/notes.md",
              contents: "# notes\n",
            }),
          };
        }),
      );
      expect(result.top.entries.slice(0, 2)).toEqual([
        { path: "dist", kind: "directory", ignored: true },
        { path: "src", kind: "directory" },
      ]);
      expect(result.top.entries.map((entry) => entry.path)).not.toContain(".git");
      expect(result.inner.entries).toEqual([
        { path: "src/telegram", kind: "directory" },
        { path: "src/main.ts", kind: "file" },
      ]);
      expect(result.found.entries[0]).toEqual({ path: "src/telegram/bot.ts", kind: "file" });
      expect(result.found.entries.map((entry) => entry.path)).not.toContain("dist/bot.js");
      expect(result.folders.entries).toEqual([{ path: "src/telegram", kind: "directory" }]);
      expect(result.capped).toMatchObject({ truncated: true });
      expect(result.capped.entries).toHaveLength(2);
      expect(result.text).toEqual({
        relativePath: "src/main.ts",
        byteLength: 23,
        binary: false,
        truncated: false,
        contents: "export const main = 1;\n",
      });
      expect(result.binary).toEqual({
        relativePath: "logo.png",
        byteLength: 4,
        binary: true,
        truncated: false,
      });
      expect(result.big).toMatchObject({ byteLength: 1024 * 1024 + 10, truncated: true });
      expect(result.big.contents).toHaveLength(1024 * 1024);
      expect(result.missing).toContain("nothing.ts");
      expect(result.missing).not.toContain(root);
      expect(result.missingFolder).toContain("src/removed");
      expect(result.missingFolder).not.toContain(root);
      expect(result.written.relativePath).toBe("src/new/notes.md");
      expect(NodeFS.readFileSync(NodePath.join(root, "src/new/notes.md"), "utf8")).toBe(
        "# notes\n",
      );
    },
  );

  it("stops walking a folder outside a repository after 10,000 folders", SLOW, async () => {
    const root = at("configs-wide");
    for (let index = 0; index <= 10_000; index += 1) {
      NodeFS.mkdirSync(NodePath.join(root, `folder-${index}`), { recursive: true });
    }
    NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "# notes\n");
    const found = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: root });
        return yield* invoke<Entries>("projects.searchEntries", { cwd: root, query: "notes" });
      }),
    );
    expect(found).toEqual({ entries: [{ path: "notes.md", kind: "file" }], truncated: true });
  });

  it("keeps every path inside its folder, through .. or a symbolic link", SLOW, async () => {
    const root = repository(at("vorea-escape"), { "inside.txt": "in\n" });
    const outside = at("outside");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "secret\n");
    NodeFS.symlinkSync(outside, NodePath.join(root, "away"));
    NodeFS.symlinkSync(NodePath.join(outside, "secret.txt"), NodePath.join(root, "secret.txt"));
    NodeFS.symlinkSync(NodePath.join(outside, "planted.txt"), NodePath.join(root, "dangling.txt"));
    NodeFS.symlinkSync(NodePath.join(root, "inside.txt"), NodePath.join(root, "alias.txt"));
    const result = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: root });
        const read = (relativePath: string) =>
          why(invoke("projects.readFile", { cwd: root, relativePath }));
        const write = (relativePath: string) =>
          why(invoke("projects.writeFile", { cwd: root, relativePath, contents: "x" }));
        return {
          readUp: yield* read("../outside/secret.txt"),
          readAbsolute: yield* read(NodePath.join(outside, "secret.txt")),
          readThroughFolder: yield* read("away/secret.txt"),
          readThroughFile: yield* read("secret.txt"),
          listThroughFolder: yield* why(
            invoke("projects.listEntries", { cwd: root, directoryPath: "away" }),
          ),
          writeUp: yield* write("../outside/planted.txt"),
          writeThroughFolder: yield* write("away/planted.txt"),
          writeThroughDangling: yield* write("dangling.txt"),
          alias: yield* invoke<Read>("projects.readFile", { cwd: root, relativePath: "alias.txt" }),
        };
      }),
    );
    for (const refusal of [
      result.readUp,
      result.readThroughFolder,
      result.readThroughFile,
      result.listThroughFolder,
      result.writeUp,
      result.writeThroughFolder,
      result.writeThroughDangling,
    ]) {
      expect(refusal).toContain("leads outside");
    }
    expect(result.readAbsolute).toContain("relative to");
    expect(NodeFS.readdirSync(outside)).toEqual(["secret.txt"]);
    expect(result.alias.contents).toBe("in\n");
  });

  it(
    "lets a person below full access reach only projects and worktrees, and an agent read only its own thread's folder",
    SLOW,
    async () => {
      const own = repository(at("configs-own"));
      const other = repository(at("configs-other"));
      NodeFS.mkdirSync(at("loose"));
      const result = await kernel.run(
        Effect.gen(function* () {
          const thread = yield* invoke<{ threadId: string; worktreePath: string | null }>(
            "threads.create",
            { folder: own, modelSelection: scripted, accessMode: "auto-accept-edits" },
          );
          const { project } = yield* invoke<{ project: Project }>("projects.add", {
            folder: other,
          });
          const person = { who: "person", level: "auto-accept-edits" } as const;
          const agent = {
            who: "agent",
            level: "auto-accept-edits",
            thread: thread.threadId,
          } as const;
          const readOnly = { who: "person", level: "read-only" } as const;
          const readOnlyAgent = { ...agent, level: "read-only" } as const;
          const readme = { relativePath: "README.md" };
          return {
            worktree: thread.worktreePath!,
            editScripts: yield* why(
              invokeAs(person, "projects.update", { projectId: project.id, scripts: [] }),
            ),
            editFolders: yield* why(
              invokeAs(person, "projects.update", {
                projectId: project.id,
                addedFolders: [{ name: "Extra", path: at("loose") }],
              }),
            ),
            personInProject: yield* invokeAs<Read>(person, "projects.readFile", {
              cwd: other,
              ...readme,
            }),
            personLoose: yield* why(invokeAs(person, "projects.listEntries", { cwd: at("loose") })),
            agentOwn: yield* invokeAs<Read>(agent, "projects.readFile", {
              cwd: thread.worktreePath!,
              ...readme,
            }),
            agentWrites: yield* why(
              invokeAs(agent, "projects.writeFile", {
                cwd: thread.worktreePath!,
                relativePath: "notes.md",
                contents: "mine\n",
              }),
            ),
            agentOther: yield* why(invokeAs(agent, "projects.readFile", { cwd: other, ...readme })),
            agentProjectFolder: yield* why(
              invokeAs(agent, "projects.searchEntries", { cwd: own, query: "read" }),
            ),
            readOnly: {
              reads: yield* invokeAs<Read>(readOnly, "projects.readFile", {
                cwd: other,
                ...readme,
              }),
              lists: yield* invokeAs<Entries>(readOnly, "projects.listEntries", { cwd: other }),
              searches: yield* invokeAs<Entries>(readOnly, "projects.searchEntries", {
                cwd: other,
                query: "readme",
              }),
              writes: yield* why(
                invokeAs(readOnly, "projects.writeFile", {
                  cwd: other,
                  relativePath: "notes.md",
                  contents: "mine\n",
                }),
              ),
            },
            readOnlyAgent: {
              own: yield* invokeAs<Read>(readOnlyAgent, "projects.readFile", {
                cwd: thread.worktreePath!,
                ...readme,
              }),
              other: yield* why(invokeAs(readOnlyAgent, "projects.listEntries", { cwd: other })),
            },
          };
        }),
      );
      expect(result.editScripts).toContain("full-access");
      expect(result.editFolders).toContain("full-access");
      expect(result.personInProject.contents).toBe("# repo\n");
      expect(result.personLoose).toContain("not a project folder");
      expect(result.agentOwn.contents).toBe("# repo\n");
      expect(result.agentWrites).toContain("not available to agents");
      expect(NodeFS.existsSync(NodePath.join(result.worktree, "notes.md"))).toBe(false);
      expect(result.agentOther).toContain("its own thread's folder");
      expect(result.agentProjectFolder).toContain("its own thread's folder");
      expect(result.readOnly.reads.contents).toBe("# repo\n");
      expect(result.readOnly.lists.entries).toContainEqual({ path: "README.md", kind: "file" });
      expect(result.readOnly.searches.entries).toEqual([{ path: "README.md", kind: "file" }]);
      expect(result.readOnly.writes).toContain("needs the auto-accept-edits level");
      expect(NodeFS.existsSync(NodePath.join(other, "notes.md"))).toBe(false);
      expect(result.readOnlyAgent.own.contents).toBe("# repo\n");
      expect(result.readOnlyAgent.other).toContain("its own thread's folder");
    },
  );
});

describe("a project folder that holds the kernel's home", () => {
  it(
    "keeps the home's files from every caller below full access, and leaves it out of lists and search",
    SLOW,
    async () => {
      const scratch = NodePath.dirname(kernel.home);
      const folder = NodeFS.mkdtempSync(NodePath.join(scratch, "configs-"));
      NodeFS.writeFileSync(NodePath.join(folder, "notes.md"), "# configs\n");
      const inner = await start(`${NodePath.basename(folder)}/home-`);
      try {
        const home = NodePath.basename(inner.home);
        const manifest = `${home}/spaces/default/extensions/scripted/extension.json`;
        const readOnly = { who: "person", level: "read-only" } as const;
        const result = await inner.run(
          Effect.gen(function* () {
            yield* invoke("projects.add", { folder });
            return {
              reads: yield* why(
                invokeAs(readOnly, "projects.readFile", { cwd: folder, relativePath: manifest }),
              ),
              listsInside: yield* why(
                invokeAs(readOnly, "projects.listEntries", { cwd: folder, directoryPath: home }),
              ),
              searchesInside: yield* why(
                invokeAs(readOnly, "projects.searchEntries", {
                  cwd: inner.home,
                  query: "extension",
                }),
              ),
              lists: yield* invokeAs<Entries>(readOnly, "projects.listEntries", { cwd: folder }),
              searches: yield* invokeAs<Entries>(readOnly, "projects.searchEntries", {
                cwd: folder,
                query: "",
              }),
              writes: yield* why(
                invokeAs({ who: "person", level: "auto" }, "projects.writeFile", {
                  cwd: folder,
                  relativePath: `${home}/notes.md`,
                  contents: "mine\n",
                }),
              ),
              personReads: yield* invoke<Read>("projects.readFile", {
                cwd: folder,
                relativePath: manifest,
              }),
              personLists: yield* invoke<Entries>("projects.listEntries", { cwd: folder }),
            };
          }),
        );
        expect(result.reads).toContain("inside Unblock's home");
        expect(result.listsInside).toContain("inside Unblock's home");
        expect(result.searchesInside).toContain("inside Unblock's home");
        expect(result.lists.entries).toEqual([{ path: "notes.md", kind: "file" }]);
        expect(result.searches.entries).toEqual([{ path: "notes.md", kind: "file" }]);
        expect(result.writes).toContain("inside Unblock's home");
        expect(NodeFS.existsSync(NodePath.join(inner.home, "notes.md"))).toBe(false);
        expect(result.personReads.contents).toContain('"name"');
        expect(result.personLists.entries).toContainEqual({ path: home, kind: "directory" });
      } finally {
        await inner.stop();
        NodeFS.rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});

const writeConfig = (cwd: string, relativePath: string) =>
  why(invoke("projects.writeFile", { cwd, relativePath, contents: "[core]\n" }));

describe("a repository's .git folder", () => {
  it(
    "is written by no one, through a path or a symbolic link, and read by a person but not a thread's agent",
    SLOW,
    async () => {
      const own = repository(at("unblock-git"));
      const result = await kernel.run(
        Effect.gen(function* () {
          const thread = yield* invoke<{ threadId: string; worktreePath: string }>(
            "threads.create",
            { folder: own, modelSelection: scripted, accessMode: "full-access" },
          );
          const worktree = thread.worktreePath;
          NodeFS.symlinkSync(NodePath.join(own, ".git", "config"), NodePath.join(own, "config"));
          const agent = { who: "agent", level: "full-access", thread: thread.threadId } as const;
          return {
            config: yield* writeConfig(own, ".git/config"),
            hook: yield* writeConfig(own, ".git/hooks/pre-commit"),
            fromInside: yield* writeConfig(NodePath.join(own, ".git"), "config"),
            throughLink: yield* writeConfig(own, "config"),
            worktreeFile: yield* writeConfig(worktree, ".git"),
            personReads: yield* invoke<Read>("projects.readFile", {
              cwd: own,
              relativePath: ".git/HEAD",
            }),
            agentReads: yield* why(
              invokeAs(agent, "projects.readFile", { cwd: worktree, relativePath: ".git" }),
            ),
            agentLists: yield* why(
              invokeAs(agent, "projects.listEntries", { cwd: worktree, directoryPath: ".git" }),
            ),
          };
        }),
      );
      for (const refusal of [
        result.config,
        result.hook,
        result.fromInside,
        result.throughLink,
        result.worktreeFile,
      ]) {
        expect(refusal).toContain("inside a repository's .git");
      }
      expect(NodeFS.readFileSync(NodePath.join(own, ".git", "config"), "utf8")).not.toBe(
        "[core]\n",
      );
      expect(NodeFS.existsSync(NodePath.join(own, ".git", "hooks", "pre-commit"))).toBe(false);
      expect(result.personReads.contents).toMatch(/^ref: /);
      expect(result.agentReads).toContain("inside a repository's .git");
      expect(result.agentLists).toContain("inside a repository's .git");
    },
  );
});

/** A new key paired as a link below full access, through a link code redeemed over the channel. */
const linkAs = (name: string, level = "auto-accept-edits") =>
  Effect.gen(function* () {
    yield* invoke("settings.set", {
      id: "machines.listen",
      value: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status", {});
    const { code } = yield* invoke<{ code: string }>("machines.pair", {
      kind: "link",
      level,
    });
    const key = yield* Effect.orDie(Identity.load(at("links", `${name}.key`)));
    const linked = yield* Effect.orDie(
      Remote.connect({
        url: listen.url ?? "",
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    return <A>(id: string, input: object) =>
      // The command's output Schema decided this shape on the kernel's side.
      client["command.invoke"]({ id, input }) as Effect.Effect<
        A,
        Effect.Error<ReturnType<(typeof client)["command.invoke"]>>
      >;
  });

describe("a project's files from a link below full access", () => {
  it(
    "reads only in the threads that link started, at any level, not in threads.linkFolders, and writes nowhere",
    SLOW,
    async () => {
      const listed = at("linked");
      const repo = repository(NodePath.join(listed, "monodrive"));
      const elsewhere = repository(at("fsearch-own"));
      const readme = { relativePath: "README.md" };
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "threads.linkFolders", value: [listed] });
          const local = yield* invoke<{ worktreePath: string }>("threads.create", {
            folder: elsewhere,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const call = yield* linkAs("monodrive");
          const started = yield* call<{ worktreePath: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const reader = yield* linkAs("vorea", "read-only");
          return {
            readOnlyLink: yield* why(
              reader("projects.readFile", { cwd: started.worktreePath, ...readme }),
            ),
            listedFolder: yield* why(call("projects.readFile", { cwd: repo, ...readme })),
            ownThread: yield* call<Entries>("projects.searchEntries", {
              cwd: started.worktreePath,
              query: "readme",
            }),
            otherProject: yield* why(call("projects.readFile", { cwd: elsewhere, ...readme })),
            otherThread: yield* why(call("projects.listEntries", { cwd: local.worktreePath })),
            writes: yield* why(
              call("projects.writeFile", {
                cwd: started.worktreePath,
                relativePath: "x.md",
                contents: "x",
              }),
            ),
          };
        }),
      );
      expect(result.readOnlyLink).toContain("vorea's link reads files only");
      expect(result.listedFolder).toContain("monodrive's link reads files only");
      expect(result.ownThread.entries).toEqual([{ path: "README.md", kind: "file" }]);
      expect(result.otherProject).toContain("monodrive's link reads files only");
      expect(result.otherThread).toContain("monodrive's link reads files only");
      expect(result.writes).toContain("projects.writeFile is not available");
    },
  );
});
