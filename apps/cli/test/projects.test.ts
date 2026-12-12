import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { gitIn, invoke, repository, scripted, start, why } from "./scriptedKernel.ts";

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
const at = (...parts: Array<string>) => NodePath.join(kernel.home, ...parts);

beforeAll(async () => {
  kernel = await start("projects-");
});

afterAll(async () => {
  await kernel.stop();
});

const list = (archived?: boolean) =>
  Effect.map(
    invoke<{ projects: ReadonlyArray<Project> }>(
      "projects.list",
      archived === undefined ? {} : { archived },
    ),
    ({ projects }) => projects,
  );

describe("projects", () => {
  it(
    "adds a folder once, shares it with threads started there, and changes, pins, archives and removes it",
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
          yield* invoke("projects.update", { projectId: other.project.id, archived: true });
          const withoutArchived = yield* list();
          const archived = yield* list(true);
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
            withoutArchived,
            archived,
            keptWhileThreads,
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
      expect(result.pinned.project).toMatchObject({
        pinnedAt: expect.any(String),
        defaultThreadEnvMode: "worktree",
      });
      expect(result.ordered.map((project) => project.id)).toEqual([
        result.other.project.id,
        result.added.project.id,
      ]);
      expect(result.withoutArchived.map((project) => project.id)).toEqual([
        result.added.project.id,
      ]);
      expect(result.archived.map((project) => project.id)).toEqual([result.other.project.id]);
      expect(result.keptWhileThreads).toContain("threads.delete");
      expect(NodeFS.existsSync(result.folder)).toBe(true);
      expect(result.removed.removed).toBe(true);
      expect(result.afterRemoval).toEqual([]);
      expect(result.notAFolder).toContain("There is no folder");
      expect(result.relative).toContain("absolute path");
    },
  );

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
          return yield* invoke<{
            repository: { canonicalKey: string } | null;
            repositories: ReadonlyArray<{ name: string; path: string }>;
            projectFile: unknown;
          }>("projects.get", { projectId: project.id });
        }),
      );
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
});
