import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fakeClaude.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures/", import.meta.url));

const AGENT: Caller = { who: "agent", level: "auto-accept-edits", thread: "thread-1" };

const children: Array<NodeChildProcess.ChildProcess> = [];
const homes: Array<string> = [];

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

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const install = (home: string, fixture: string, id = fixture) => {
  const target = NodePath.join(home, "spaces", "default", "extensions", id);
  NodeFS.cpSync(NodePath.join(FIXTURES, fixture, "src"), NodePath.join(target, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(FIXTURES, fixture, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

const startKernel = async (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `git-${name}-`));
  homes.push(home);
  install(home, "git-folders");
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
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
          KernelClient.layerSocket.pipe(
            Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
          ),
        ),
        Effect.scoped,
      ),
    );
  await run(until((all) => active(all, "git") && active(all, "git-folders")));
  await run(invoke("settings.set", { id: "git.fetchInterval", value: 86_400 }));
  return { home, pid: kernel.pid!, run };
};

const active = (all: ReadonlyMap<string, ExtensionStatus>, id: string) =>
  all.get(id)?.state === "active";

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

const invoke = (id: string, input: unknown, caller?: Caller) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["command.invoke"]({ id, input, ...(caller ? { caller } : {}) });
  });

const refusal = (id: string, input: unknown, caller?: Caller) =>
  Effect.map(Effect.flip(invoke(id, input, caller)), (error) => error.message);

interface LocalStatus {
  readonly refName: string | null;
  readonly hasWorkingTreeChanges: boolean;
  readonly workingTree: {
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly insertions: number;
      readonly deletions: number;
    }>;
  };
}
interface RemoteStatus {
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
  readonly behindCount: number;
}
type StatusEvent =
  | { readonly _tag: "snapshot"; readonly local: LocalStatus; readonly remote: RemoteStatus | null }
  | { readonly _tag: "localUpdated"; readonly local: LocalStatus }
  | { readonly _tag: "remoteUpdated"; readonly remote: RemoteStatus | null };
interface Status {
  readonly local: LocalStatus;
  readonly remote: RemoteStatus | null;
}

/**
 * Subscribes to `git.status` and folds its items into the status they
 * describe; `reaches` waits for an item after which that status matches.
 */
const watchStatus = (folder: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const items = yield* Queue.unbounded<StatusEvent>();
    yield* client["stream.subscribe"]({ id: "git.status", input: { folder } }).pipe(
      Stream.runForEach(({ item }) => Queue.offer(items, item as StatusEvent)),
      Effect.forkScoped,
    );
    let current: Status | undefined;
    const reaches = (matches: (status: Status) => boolean) =>
      Effect.gen(function* () {
        while (current === undefined || !matches(current)) {
          const event = yield* Queue.take(items);
          if (event._tag === "snapshot") current = { local: event.local, remote: event.remote };
          else if (current !== undefined) {
            current =
              event._tag === "localUpdated"
                ? { ...current, local: event.local }
                : { ...current, remote: event.remote };
          }
        }
        return current;
      });
    return { reaches };
  });

const changed = (status: Status, path: string) =>
  status.local.workingTree.files.find((file) => file.path === path);

/** A bare repository with one commit on main, and a checkout of it that tracks it. */
const repositories = (home: string) => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(home, "repo-")));
  const bare = NodePath.join(root, "fsearch.git");
  const work = NodePath.join(root, "fsearch");
  git(root, "init", "--bare", "-b", "main", bare);
  git(root, "clone", bare, work);
  NodeFS.writeFileSync(NodePath.join(work, "README.md"), "fsearch\n");
  NodeFS.mkdirSync(NodePath.join(work, "src"));
  NodeFS.writeFileSync(NodePath.join(work, "src", "walk.ts"), "export const walk = 1;\n");
  git(work, "add", "README.md", "src/walk.ts");
  git(work, "commit", "-m", "Start fsearch");
  git(work, "push", "-u", "origin", "main");
  return { root, bare, work };
};

const watchedInodes = (pid: number) => {
  const inodes = new Set<number>();
  const fds = NodePath.join("/proc", String(pid), "fdinfo");
  for (const fd of NodeFS.readdirSync(fds)) {
    let info: string;
    try {
      info = NodeFS.readFileSync(NodePath.join(fds, fd), "utf8");
    } catch {
      continue;
    }
    for (const match of info.matchAll(/^inotify wd:\S+ ino:([0-9a-f]+)/gm)) {
      inodes.add(Number.parseInt(match[1]!, 16));
    }
  }
  return inodes;
};

describe("git", () => {
  let kernel: Awaited<ReturnType<typeof startKernel>>;
  beforeAll(async () => {
    kernel = await startKernel("main");
  });

  it("streams a repository's status and sends each edit, commit and branch switch as a change", async () => {
    const { work } = repositories(kernel.home);
    const result = await kernel.run(
      Effect.gen(function* () {
        const stream = yield* watchStatus(work);
        const snapshot = yield* stream.reaches((status) => status.remote?.hasUpstream === true);

        NodeFS.writeFileSync(NodePath.join(work, "README.md"), "fsearch\nfast file search\n");
        const edited = yield* stream.reaches(
          (status) => changed(status, "README.md") !== undefined,
        );
        NodeFS.writeFileSync(NodePath.join(work, "src", "walk.ts"), "export const walk = 2;\n");
        yield* stream.reaches((status) => changed(status, "src/walk.ts") !== undefined);
        NodeFS.mkdirSync(NodePath.join(work, "docs"));
        NodeFS.writeFileSync(NodePath.join(work, "docs", "usage.md"), "# Usage\n");
        git(work, "add", "docs/usage.md");
        yield* stream.reaches((status) => changed(status, "docs/usage.md") !== undefined);
        NodeFS.writeFileSync(
          NodePath.join(work, "docs", "usage.md"),
          "# Usage\n\nfsearch <query>\n",
        );
        const nested = yield* stream.reaches(
          (status) => changed(status, "docs/usage.md")?.insertions === 3,
        );

        git(work, "add", "README.md", "src/walk.ts", "docs/usage.md");
        git(work, "commit", "-m", "Describe fsearch");
        const committed = yield* stream.reaches(
          (status) => !status.local.hasWorkingTreeChanges && status.remote?.aheadCount === 1,
        );

        git(work, "switch", "-c", "search-index");
        const switched = yield* stream.reaches((status) => status.local.refName === "search-index");
        return { snapshot, edited, nested, committed, switched };
      }),
    );

    expect(result.snapshot.local).toMatchObject({ refName: "main", hasWorkingTreeChanges: false });
    expect(result.edited.local.hasWorkingTreeChanges).toBe(true);
    expect(changed(result.nested, "src/walk.ts")).toMatchObject({ insertions: 1, deletions: 1 });
    expect(result.committed).toMatchObject({
      local: { refName: "main" },
      remote: { hasUpstream: true, behindCount: 0 },
    });
    expect(result.switched.local.hasWorkingTreeChanges).toBe(false);
  });

  it("commits and pushes with the user's own identity, pulls, and creates and switches branches", async () => {
    const { root, bare, work } = repositories(kernel.home);
    const result = await kernel.run(
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(work, "index.ts"), "export const search = 1;\n");
        const committed = yield* invoke("git.commit", { folder: work, message: "Add search" });
        const pushed = yield* invoke("git.push", { folder: work });

        const other = NodePath.join(root, "other");
        git(root, "clone", bare, other);
        NodeFS.writeFileSync(NodePath.join(other, "CHANGELOG.md"), "0.1.0\n");
        git(other, "add", "CHANGELOG.md");
        git(other, "commit", "-m", "Start a changelog");
        git(other, "push");
        const pulled = yield* invoke("git.pull", { folder: work });

        const created = yield* invoke("git.createBranch", {
          folder: work,
          name: "ranking",
          switch: true,
        });
        const onBranch = git(work, "branch", "--show-current");
        const switched = yield* invoke("git.switch", { folder: work, name: "main" });
        const refs = (yield* invoke("git.refs", { folder: work, kind: "local" })) as {
          readonly refs: ReadonlyArray<{ readonly name: string; readonly current: boolean }>;
        };
        return { committed, pushed, pulled, created, onBranch, switched, refs, other };
      }),
    );

    expect(result.committed).toMatchObject({
      commit: { status: "created", subject: "Add search" },
      push: { status: "skipped_not_requested" },
    });
    expect(result.pushed).toMatchObject({ push: { status: "pushed", branch: "main" } });
    expect(git(bare, "log", "-1", "--skip=1", "--format=%an <%ae> %s", "main")).toBe(
      "Unblock Tests <tests@unblock.invalid> Add search",
    );
    expect(result.pulled).toMatchObject({ status: "pulled", refName: "main" });
    expect(git(work, "rev-parse", "HEAD")).toBe(git(result.other, "rev-parse", "HEAD"));
    expect(result.created).toEqual({ refName: "ranking" });
    expect(result.onBranch).toBe("ranking");
    expect(result.switched).toEqual({ refName: "main" });
    expect(
      result.refs.refs
        .map(({ name, current }) => ({ name, current }))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "main", current: true },
      { name: "ranking", current: false },
    ]);
  });

  it("reads a branch's commits, a diff and a file on both sides of it", async () => {
    const { work } = repositories(kernel.home);
    NodeFS.writeFileSync(NodePath.join(work, "README.md"), "fsearch\nnow faster\n");
    const result = await kernel.run(
      Effect.gen(function* () {
        const commits = yield* invoke("git.commits", { folder: work });
        const diff = (yield* invoke("git.diff", { folder: work })) as {
          readonly sources: ReadonlyArray<{ readonly kind: string; readonly diff: string }>;
        };
        const contents = yield* invoke("git.fileContents", {
          folder: work,
          sourceKind: "working-tree",
          changeType: "change",
          baseRef: null,
          headRef: null,
          oldPath: "README.md",
          newPath: "README.md",
        });
        return { commits, diff, contents };
      }),
    );

    expect(result.commits).toMatchObject({ truncated: false });
    const workingTree = result.diff.sources.find((source) => source.kind === "working-tree");
    expect(workingTree?.diff).toContain("+now faster");
    expect(result.contents).toEqual({
      oldContents: "fsearch\n",
      newContents: "fsearch\nnow faster\n",
    });
  });

  it("refuses what it must, saying what to do", async () => {
    const { root, work } = repositories(kernel.home);
    const plain = NodePath.join(root, "notes");
    NodeFS.mkdirSync(plain);
    const local = NodePath.join(root, "local-only");
    git(root, "init", "-b", "main", local);
    NodeFS.writeFileSync(NodePath.join(local, "a.txt"), "a\n");
    git(local, "add", "a.txt");
    git(local, "commit", "-m", "First");

    const result = await kernel.run(
      Effect.gen(function* () {
        const notRepository = yield* refusal("git.commit", { folder: plain, message: "Notes" });
        const outside = yield* refusal("git.refresh", { folder: work }, AGENT);
        yield* invoke("settings.set", {
          id: "git-folders.folders",
          value: [
            { path: work, kind: "worktree" },
            { path: local, kind: "project" },
          ],
        });
        const known = (yield* invoke("git.refresh", { folder: work }, AGENT)) as {
          readonly refName: string;
        };
        yield* invoke("settings.set", {
          id: "git-folders.running",
          value: [{ folder: work, thread: "thread-2", title: "Index the home folder" }],
        });
        const busy = yield* refusal("git.switch", { folder: work, name: "main" }, AGENT);
        const busyCreate = yield* refusal(
          "git.createBranch",
          { folder: work, name: "ranking", switch: true },
          AGENT,
        );
        const ownThread = yield* invoke(
          "git.switch",
          { folder: work, name: "main" },
          { ...AGENT, thread: "thread-2" },
        );
        const noRemote = yield* refusal("git.push", { folder: local });
        const relative = yield* refusal("git.refresh", { folder: "fsearch" });
        return { notRepository, outside, known, busy, busyCreate, ownThread, noRemote, relative };
      }),
    );

    expect(result.notRepository).toContain(`${plain} is not in a Git repository. Run git.init`);
    expect(result.outside).toContain(
      `${work} is not a project folder or a thread's worktree, so Git commands cannot run there.`,
    );
    expect(result.known.refName).toBe("main");
    expect(result.busy).toContain(
      `Thread "Index the home folder" is running in ${work}, so switching branches there would change its files under it.`,
    );
    expect(result.busyCreate).toContain(`Thread "Index the home folder" is running`);
    expect(git(work, "branch", "--list", "ranking")).toBe("");
    expect(result.ownThread).toEqual({ refName: "main" });
    expect(result.noRemote).toContain(`${local} has no remote to push to. Add one with git remote`);
    expect(result.relative).toContain("Give folder as an absolute path");
  });
});

describe("git unloading", () => {
  it("leaves no command, stream or watcher behind once it is replaced", async () => {
    const kernel = await startKernel("unload");
    const { work } = repositories(kernel.home);
    const inodes = new Set(
      [work, NodePath.join(work, ".git"), NodePath.join(work, ".git", "refs", "heads")].map(
        (folder) => NodeFS.statSync(folder).ino,
      ),
    );
    const watchingRepository = () =>
      process.platform !== "linux" ||
      [...watchedInodes(kernel.pid)].some((inode) => inodes.has(inode));

    const result = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const stream = yield* watchStatus(work);
        yield* stream.reaches(() => true);
        const ended = yield* client["stream.subscribe"]({
          id: "git.status",
          input: { folder: work },
        }).pipe(Stream.runDrain, Effect.exit, Effect.forkScoped);
        const watchingWhileOpen = watchingRepository();

        install(kernel.home, "git-off", "git");
        yield* until((all) => all.get("git")?.name === "Git, turned off");
        yield* Fiber.join(ended);
        const commands = (yield* client["command.list"]()).filter(({ id }) =>
          id.startsWith("git."),
        );
        return { watchingWhileOpen, commands };
      }),
    );

    expect(result.watchingWhileOpen).toBe(true);
    expect(result.commands).toEqual([]);
    if (process.platform === "linux") {
      expect([...watchedInodes(kernel.pid)].filter((inode) => inodes.has(inode))).toEqual([]);
    }
  });
});
