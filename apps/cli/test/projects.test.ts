import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { gitIn, invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";
import { SLOW, type Project, kernel, at } from "./projects-kernel.ts";

const list = () =>
  Effect.map(
    invoke<{ projects: ReadonlyArray<Project> }>("projects.list", {}),
    ({ projects }) => projects,
  );

const createIn = (folder: string, title: string, workspace: object) =>
  invoke<{ threadId: string; worktreePath: string | null }>("threads.create", {
    folder,
    title,
    modelSelection: scripted,
    accessMode: "full-access",
    workspace,
  });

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
      expect(result.keptWhileThreads).toContain("deleteThreads");
      expect(NodeFS.existsSync(result.folder)).toBe(true);
      expect(result.removed.removed).toBe(true);
      expect(result.afterRemoval.map((project) => project.id)).toEqual([result.other.project.id]);
      expect(result.notAFolder).toContain("There is no folder");
      expect(result.relative).toContain("absolute path");
    },
  );

  it(
    "removes a project with its threads only when asked, and keeps every thread while one would lose work",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const folder = repository(at("retired"));
          const other = repository(at("kept"));
          const settled = yield* createIn(folder, "Settled", { type: "folder" });
          yield* invoke("threads.settle", { threadId: settled.threadId });
          const running = yield* createIn(folder, "Running", { type: "folder" });
          yield* invoke("threads.send", { threadId: running.threadId, text: "Take your time." });
          yield* invoke("scripted.next-turn", { threadId: running.threadId });
          const edited = yield* createIn(folder, "Edited", { type: "worktree" });
          const elsewhere = yield* createIn(other, "Elsewhere", { type: "folder" });
          const { projection } = yield* invoke<{
            projection: { thread: { projectId: string; worktreePath: string } };
          }>("threads.get", { threadId: edited.threadId });
          const { projectId, worktreePath } = projection.thread;
          NodeFS.writeFileSync(NodePath.join(worktreePath, "draft.md"), "Unsaved\n");
          const live = Effect.map(
            invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", {}),
            ({ threads }) => threads.map(({ threadId }) => threadId),
          );
          const check = yield* invoke<{
            losses: ReadonlyArray<{ title: string; reason: string }>;
          }>("projects.checkRemove", { projectId });
          const refused = yield* why(invoke("projects.remove", { projectId, deleteThreads: true }));
          const afterRefusal = yield* live;
          const belowLevel = yield* why(
            invokeAs({ who: "person", level: "auto-accept-edits" }, "projects.remove", {
              projectId,
              deleteThreads: true,
              discardChanges: true,
            }),
          );
          const removed = yield* invoke("projects.remove", {
            projectId,
            deleteThreads: true,
            discardChanges: true,
          });
          return {
            ids: { running, edited, elsewhere },
            check,
            refused,
            afterRefusal,
            belowLevel,
            removed,
            worktreeLeft: NodeFS.existsSync(worktreePath),
            folderLeft: NodeFS.existsSync(NodePath.join(folder, ".git")),
            left: yield* live,
            projects: (yield* list()).map((project) => project.id),
            projectId,
          };
        }),
      );
      expect(result.check).toMatchObject({ losses: [{ title: "Edited" }] });
      expect(result.refused).toContain("“Edited”");
      expect(result.afterRefusal).toEqual(
        expect.arrayContaining([result.ids.running.threadId, result.ids.edited.threadId]),
      );
      expect(result.belowLevel).toContain("projects.remove");
      expect(result.removed).toEqual({ removed: true, threadsDeleted: 3 });
      expect(result.worktreeLeft).toBe(false);
      expect(result.folderLeft).toBe(true);
      expect(result.left).toContain(result.ids.elsewhere.threadId);
      expect(result.left).not.toContain(result.ids.running.threadId);
      expect(result.projects).not.toContain(result.projectId);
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

  it("lists the icon found in a project's folder beside the one chosen for it", SLOW, async () => {
    const declared = repository(at("declared-icon"));
    NodeFS.mkdirSync(NodePath.join(declared, "public", "brand"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(declared, "index.html"),
      '<link rel="icon" href="/brand/mark.svg" />',
    );
    NodeFS.writeFileSync(NodePath.join(declared, "public", "brand", "mark.svg"), "<svg/>");
    NodeFS.writeFileSync(NodePath.join(declared, "chosen.png"), "png");
    const plain = repository(at("no-icon"));

    const listed = await kernel.run(
      Effect.gen(function* () {
        const { project } = yield* invoke<{ project: Project }>("projects.add", {
          folder: declared,
        });
        yield* invoke("projects.add", { folder: plain });
        yield* invoke("projects.update", { projectId: project.id, faviconPath: "chosen.png" });
        return yield* invoke<{ projects: ReadonlyArray<Project> }>("projects.list", {});
      }),
    );

    const icons = (folder: string) => {
      const { faviconPath, automaticIconPath } = listed.projects.find(
        ({ workspaceRoot }) => workspaceRoot === folder,
      ) as Project & { faviconPath?: string | null; automaticIconPath?: string | null };
      return { faviconPath, automaticIconPath };
    };
    expect(icons(declared)).toEqual({
      faviconPath: "chosen.png",
      automaticIconPath: "public/brand/mark.svg",
    });
    expect(icons(plain).automaticIconPath).toBeNull();
  });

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
