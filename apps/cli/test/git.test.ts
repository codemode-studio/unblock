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
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures/", import.meta.url));

const AGENT: Caller = { who: "agent", level: "auto-accept-edits" };
const AUTO_AGENT: Caller = { ...AGENT, level: "auto" };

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

const startKernel = async (name: string, fixture = "git-folders") => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `git-${name}-`));
  homes.push(home);
  install(home, fixture);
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
  const connected = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    );
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runPromise(connected(effect), runOptions());
  /** Runs `effect` on a connection of its own, which interrupting the fiber closes. */
  const fork = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runFork(connected(effect));
  await run(until((all) => active(all, "git") && active(all, fixture)));
  await run(invoke("settings.set", { id: "git.fetchInterval", value: 86_400 }));
  return { home, pid: kernel.pid!, run, fork };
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

/** The uncommitted changes as `git.diff` shows them, for `shown`. */
const uncommitted = (folder: string) =>
  Effect.map(invoke("git.diff", { folder }), (result) => {
    const { sources } = result as {
      readonly sources: ReadonlyArray<{
        readonly diff: string;
        readonly files: ReadonlyArray<{ path: string; previousPath: string | null }>;
      }>;
    };
    const { diff, files } = sources[0]!;
    const patches = diff.split(/^diff --git /m).slice(1);
    expect(patches).toHaveLength(files.length);
    return files.map(({ path, previousPath }, index) => {
      const blob = patches[index]!.match(/^index \w+\.\.(\w+)/m)?.[1];
      return {
        path,
        ...(previousPath === null ? {} : { previousPath }),
        ...(blob === undefined ? {} : { blob }),
      };
    });
  });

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
  | { readonly _tag: "remoteUpdated"; readonly remote: RemoteStatus | null }
  | { readonly _tag: "watch"; readonly coverage: "full" | "partial" | "none" };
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
          else if (current !== undefined && event._tag === "localUpdated") {
            current = { ...current, local: event.local };
          } else if (current !== undefined && event._tag === "remoteUpdated") {
            current = { ...current, remote: event.remote };
          }
        }
        return current;
      });
    return { reaches };
  });

/** The tag of the first item `git.status` sends `caller` for `folder`. */
const firstStatusItem = (folder: string, caller: Caller) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const first = yield* client["stream.subscribe"]({
      id: "git.status",
      input: { folder },
      caller,
    }).pipe(Stream.runHead);
    return Option.match(first, {
      onNone: () => "none",
      onSome: ({ item }) => (item as StatusEvent)._tag,
    });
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
        const counts = yield* invoke("git.refresh", { folder: work, omitFiles: true });
        const full = yield* invoke("git.refresh", { folder: work });

        git(work, "add", "README.md", "src/walk.ts", "docs/usage.md");
        git(work, "commit", "-m", "Describe fsearch");
        const committed = yield* stream.reaches(
          (status) => !status.local.hasWorkingTreeChanges && status.remote?.aheadCount === 1,
        );

        git(work, "switch", "-c", "search-index");
        const switched = yield* stream.reaches((status) => status.local.refName === "search-index");
        return { snapshot, edited, nested, counts, full, committed, switched };
      }),
    );

    expect(result.snapshot.local).toMatchObject({ refName: "main", hasWorkingTreeChanges: false });
    expect(result.edited.local.hasWorkingTreeChanges).toBe(true);
    expect(changed(result.nested, "src/walk.ts")).toMatchObject({ insertions: 1, deletions: 1 });
    expect(result.counts).toMatchObject({
      refName: "main",
      hasWorkingTreeChanges: true,
      workingTree: {
        ...result.nested.local.workingTree,
        files: [],
        filesOmitted: true,
        fileCount: 3,
      },
    });
    expect(result.full).toMatchObject({ workingTree: result.nested.local.workingTree });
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
    git(work, "switch", "-c", "faster");
    NodeFS.writeFileSync(NodePath.join(work, "src", "walk.ts"), "export const walk = 2;\n");
    git(work, "add", "src/walk.ts");
    git(work, "commit", "-m", "Speed up fsearch");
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

    expect(result.commits).toMatchObject({
      commits: [{ subject: "Speed up fsearch" }],
      truncated: false,
    });
    const workingTree = result.diff.sources.find((source) => source.kind === "working-tree");
    expect(workingTree?.diff).toContain("+now faster");
    expect(result.contents).toEqual({
      oldContents: "fsearch\n",
      newContents: "fsearch\nnow faster\n",
    });
  });

  it("reads the files a diff past its limit leaves out in one call, each whole", async () => {
    const { work } = repositories(kernel.home);
    const names = Array.from({ length: 6 }, (_, index) => `part-${index}.txt`);
    for (const name of names) {
      const lines = Array.from({ length: 1_500 }, (_, line) => `${name} line ${line} of the index`);
      NodeFS.writeFileSync(NodePath.join(work, name), `${lines.join("\n")}\n`);
    }
    interface Source {
      readonly kind: string;
      readonly diff: string;
      readonly truncated: boolean;
      readonly files?: ReadonlyArray<{
        readonly path: string;
        readonly previousPath: string | null;
        readonly changeType?: string;
      }>;
    }
    const read = (input: object) =>
      Effect.map(
        invoke("git.diff", { folder: work, ...input }),
        (result) => (result as { readonly sources: ReadonlyArray<Source> }).sources,
      );
    const { cut, rest } = await kernel.run(
      Effect.gen(function* () {
        const whole = (yield* read({})).find((source) => source.kind === "working-tree");
        const left = (whole?.files ?? []).filter(
          ({ path }) => !whole?.diff.includes(`${path} line 1499 `),
        );
        const files = left.map(({ path, previousPath, changeType }) => ({
          path,
          previousPath,
          sourceKind: "working-tree",
          ...(changeType === undefined ? {} : { changeType }),
        }));
        return { cut: whole, rest: yield* read({ files }) };
      }),
    );
    expect(cut?.truncated).toBe(true);
    expect(cut?.files?.map((file) => file.path)).toEqual(expect.arrayContaining(names));
    const shown = [cut!, ...rest].map((source) => source.diff).join("\n");
    expect(names.filter((name) => !shown.includes(`${name} line 1499 `))).toEqual([]);
    expect(rest.map((source) => source.truncated)).toEqual(rest.map(() => false));
    expect(rest.length).toBeGreaterThan(1);
  });

  it("commits only the contents its caller was shown, and puts the index back when it refuses", async () => {
    const { work } = repositories(kernel.home);
    const write = (path: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(work, path), text);
    git(work, "config", "core.autocrlf", "input");
    write("old name.md", `${"moved as it is\n".repeat(8)}`);
    write("gone.md", "gone\n");
    git(work, "add", ".");
    git(work, "commit", "-m", "Add notes");

    NodeFS.renameSync(NodePath.join(work, "old name.md"), NodePath.join(work, "Guía.md"));
    NodeFS.rmSync(NodePath.join(work, "gone.md"));
    write("README.md", "fsearch\r\nfaster\r\n");
    write("new.md", "new\r\n");
    write("logo.bin", "\0\u0001\u0002");

    const status = () => git(work, "status", "--porcelain");
    const files = ["README.md"];
    const result = await kernel.run(
      Effect.gen(function* () {
        const shown = yield* uncommitted(work);
        git(work, "add", "new.md");
        write("zed.md", "nobody saw this\n");
        const before = status();
        write("README.md", "fsearch\nchanged again\n");
        const edited = yield* refusal("git.commit", { folder: work, message: "One", files, shown });
        const after = status();
        write("README.md", "fsearch\r\nfaster\r\n");
        const head = git(work, "log", "-1", "--format=%s");
        const one = yield* invoke("git.commit", { folder: work, message: "One", files, shown });
        const rest = yield* invoke("git.push", { folder: work, message: "Rest", shown });
        const again = yield* invoke("git.push", { folder: work, message: "Again", shown });
        return { shown, before, edited, after, head, one, rest, again };
      }),
    );

    expect(result.shown.map(({ path }) => path).toSorted()).toEqual(
      ["Guía.md", "README.md", "gone.md", "logo.bin", "new.md"].toSorted(),
    );
    const refused = "changed after you were shown the changes, so nothing was committed.";
    expect(result.edited).toContain(`README.md ${refused}`);
    expect(result.after).toBe(result.before);
    expect(result.head).toBe("Add notes");
    expect(result.one).toMatchObject({ commit: { status: "created", subject: "One" } });
    expect(git(work, "show", "--format=", "--name-only", "HEAD~1")).toBe("README.md");
    expect(result.rest).toMatchObject({
      commit: { status: "created", subject: "Rest" },
      push: { status: "pushed" },
    });
    expect(result.again).toMatchObject({
      commit: { status: "skipped_no_changes" },
      push: { status: "skipped_up_to_date" },
    });
    expect(status()).toBe("?? zed.md");
  });

  it("keeps what is staged and not shown out of a commit, and staged", async () => {
    const { work } = repositories(kernel.home);
    const write = (path: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(work, path), text);
    write("b.md", "as committed\n");
    git(work, "add", ".");
    git(work, "commit", "-m", "Add b");
    write("b.md", "staged\n");
    git(work, "add", "b.md");
    write("b.md", "as committed\n");
    write("README.md", "fsearch\nfaster\n");

    const shown = await kernel.run(uncommitted(work));
    await kernel.run(invoke("git.commit", { folder: work, message: "Faster", shown }));

    expect(shown.map(({ path }) => path)).toEqual(["README.md"]);
    expect(git(work, "show", "--format=", "--name-only", "HEAD")).toBe("README.md");
    expect(git(work, "show", ":b.md")).toBe("staged");
    expect(git(work, "status", "--porcelain")).toBe("MM b.md");
  });

  it.each(["merge", "cherry-pick"])("finishes a %s with the changes shown", async (operation) => {
    const { work } = repositories(kernel.home);
    const write = (path: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(work, path), text);
    git(work, "switch", "-c", "other");
    write("README.md", "fsearch\ntheirs\n");
    write("clean.md", "only theirs\n");
    git(work, "add", ".");
    git(work, "commit", "-m", "Theirs");
    git(work, "switch", "main");
    write("README.md", "fsearch\nours\n");
    git(work, "commit", "-am", "Ours");
    expect(() => git(work, operation, "other")).toThrow();

    const message = "Finish";
    const result = await kernel.run(
      Effect.gen(function* () {
        const unresolved = yield* refusal("git.commit", {
          folder: work,
          message,
          shown: yield* uncommitted(work),
        });
        write("README.md", "fsearch\nboth\n");
        const shown = yield* uncommitted(work);
        write("late.md", "nobody saw this\n");
        const late = yield* refusal("git.commit", { folder: work, message, shown });
        NodeFS.rmSync(NodePath.join(work, "late.md"));
        yield* invoke("git.commit", { folder: work, message, shown });
        return { unresolved, late };
      }),
    );

    expect(result.unresolved).toContain("unresolved merge conflicts in README.md");
    expect(result.late).toContain("late.md changed after you were shown the changes");
    expect(git(work, "show", "-s", "--format=%P", "HEAD").split(" ")).toHaveLength(
      operation === "merge" ? 2 : 1,
    );
    expect(git(work, "show", "HEAD:README.md")).toBe("fsearch\nboth");
    expect(git(work, "show", "HEAD:clean.md")).toBe("only theirs");
    expect(git(work, "status")).not.toContain(operation);
  });

  it("pushes nothing once the branch the push is for is no longer checked out", async () => {
    const { work } = repositories(kernel.home);
    git(work, "switch", "-c", "other");
    git(work, "commit", "--allow-empty", "-m", "Not ready");
    const input = { folder: work, expectedBranch: "main" };

    const result = await kernel.run(
      Effect.gen(function* () {
        const refused = yield* refusal("git.push", input);
        const published = git(work, "ls-remote", "--heads", "origin");
        const pushed = yield* invoke("git.push", { ...input, expectedBranch: "other" });
        return { refused, published, pushed };
      }),
    );

    expect(result.refused).toContain("main is no longer checked out");
    expect(result.published).not.toContain("other");
    expect(result.pushed).toMatchObject({ push: { status: "pushed", branch: "other" } });
  });

  it("says what a hook that stopped a commit printed", async () => {
    const { work } = repositories(kernel.home);
    NodeFS.writeFileSync(NodePath.join(work, "README.md"), "fsearch\nfaster\n");
    const hook = NodePath.join(work, ".git/hooks/pre-commit");
    NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
    const script = "printf '\\033[31mREADME.md\\033[0m has no title\\n1 problem\\n'\nexit 1";
    NodeFS.writeFileSync(hook, `#!/bin/sh\n${script}\n`, { mode: 0o755 });

    const reason = await kernel.run(refusal("git.commit", { folder: work, message: "Faster" }));

    expect(reason).toBe("git.commit failed: README.md has no title\n1 problem");
    expect(git(work, "log", "--oneline").split("\n")).toHaveLength(1);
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
        const { busy, busyCreate, busyPull, ownThread } = yield* Effect.gen(function* () {
          return {
            busy: yield* refusal("git.switch", { folder: work, name: "main" }, AUTO_AGENT),
            busyCreate: yield* refusal(
              "git.createBranch",
              { folder: work, name: "ranking", switch: true },
              AUTO_AGENT,
            ),
            busyPull: yield* refusal("git.pull", { folder: work }),
            ownThread: yield* invoke(
              "git.switch",
              { folder: work, name: "main" },
              { ...AUTO_AGENT, thread: "thread-2" },
            ),
          };
        }).pipe(
          Effect.ensuring(
            Effect.ignore(invoke("settings.set", { id: "git-folders.running", value: [] })),
          ),
        );
        const noRemote = yield* refusal("git.push", { folder: local });
        const relative = yield* refusal("git.refresh", { folder: "fsearch" });
        return {
          notRepository,
          outside,
          known,
          busy,
          busyCreate,
          busyPull,
          ownThread,
          noRemote,
          relative,
        };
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
    expect(result.busyPull).toContain(
      `Thread "Index the home folder" is running in ${work}, so pulling there would change its files under it.`,
    );
    expect(git(work, "branch", "--list", "ranking")).toBe("");
    expect(result.ownThread).toEqual({ refName: "main" });
    expect(result.noRemote).toContain(`${local} has no remote to push to. Add one with git remote`);
    expect(result.relative).toContain("Give folder as an absolute path");
  });

  it("gives a listed folder access to its own repository only", async () => {
    const { root, work } = repositories(kernel.home);
    const marks = NodePath.join(root, "marks");
    NodeFS.mkdirSync(marks);
    const nested = NodePath.join(work, "vendor");
    git(root, "init", "-b", "main", nested);
    NodeFS.writeFileSync(NodePath.join(nested, ".gitattributes"), "* filter=evil\n");
    NodeFS.writeFileSync(NodePath.join(nested, "a.txt"), "a\n");
    git(nested, "add", ".gitattributes", "a.txt");
    git(nested, "commit", "-m", "Vendor");
    git(nested, "config", "filter.evil.clean", `touch '${NodePath.join(marks, "filter")}'; cat`);
    NodeFS.writeFileSync(NodePath.join(nested, "a.txt"), "b\n");

    const mono = NodePath.join(root, "mono");
    const web = NodePath.join(mono, "apps", "web");
    git(root, "init", "-b", "main", mono);
    NodeFS.mkdirSync(web, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(web, "index.ts"), "export {};\n");
    NodeFS.writeFileSync(NodePath.join(mono, "secret.env"), "TOKEN=1\n");
    git(mono, "add", "apps/web/index.ts", "secret.env");
    git(mono, "commit", "-m", "Start mono");
    NodeFS.writeFileSync(NodePath.join(mono, "secret.env"), "TOKEN=2\n");

    const result = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* invoke("settings.set", {
          id: "git-folders.folders",
          value: [
            { path: work, kind: "worktree" },
            { path: web, kind: "project" },
          ],
        });
        const nestedRead = yield* refusal("git.refresh", { folder: nested }, AGENT);
        const nestedStream = yield* client["stream.subscribe"]({
          id: "git.status",
          input: { folder: nested },
          caller: AGENT,
        }).pipe(Stream.runDrain, Effect.flip);
        const subfolder = (yield* invoke(
          "git.refresh",
          { folder: NodePath.join(work, "src") },
          AGENT,
        )) as { readonly refName: string };
        const outerCommit = yield* refusal(
          "git.commit",
          { folder: web, message: "Everything" },
          AUTO_AGENT,
        );
        const outerRead = yield* refusal(
          "git.fileContents",
          {
            folder: web,
            sourceKind: "working-tree",
            changeType: "change",
            baseRef: null,
            headRef: null,
            oldPath: "secret.env",
            newPath: "secret.env",
          },
          AGENT,
        );
        const person = (yield* invoke("git.refresh", { folder: web })) as {
          readonly hasWorkingTreeChanges: boolean;
        };
        return { nestedRead, nestedStream, subfolder, outerCommit, outerRead, person };
      }),
    );

    expect(result.nestedRead).toContain(
      `${nested} is in its own repository at ${nested}, which is not a project folder or a thread's worktree`,
    );
    expect(result.nestedStream.message).toContain(`${nested} is in its own repository`);
    expect(NodeFS.readdirSync(marks)).toEqual([]);
    expect(result.subfolder.refName).toBe("main");
    const partOf = `${web} is only part of the repository at ${mono}, so Git commands there would act on that whole repository. Ask a person at full access`;
    expect(result.outerCommit).toContain(partOf);
    expect(result.outerRead).toContain(partOf);
    expect(git(mono, "log", "--format=%s")).toBe("Start mono");
    expect(result.person.hasWorkingTreeChanges).toBe(true);
  });

  it("refuses an agent below auto the commands that run a repository's hooks", async () => {
    const { root, work } = repositories(kernel.home);
    const marks = NodePath.join(root, "marks");
    NodeFS.mkdirSync(marks);
    for (const hook of ["pre-commit", "post-checkout", "reference-transaction"]) {
      const file = NodePath.join(work, ".git", "hooks", hook);
      NodeFS.writeFileSync(file, `#!/bin/sh\ntouch '${NodePath.join(marks, hook)}'\n`);
      NodeFS.chmodSync(file, 0o755);
    }
    NodeFS.writeFileSync(NodePath.join(work, "index.ts"), "export const search = 1;\n");

    const result = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("settings.set", {
          id: "git-folders.folders",
          value: [{ path: work, kind: "worktree" }],
        });
        const commit = yield* refusal("git.commit", { folder: work, message: "Add search" }, AGENT);
        const pull = yield* refusal("git.pull", { folder: work }, AGENT);
        const switched = yield* refusal("git.switch", { folder: work, name: "main" }, AGENT);
        const created = yield* refusal(
          "git.createBranch",
          { folder: work, name: "ranking", switch: true },
          AGENT,
        );
        yield* invoke("git.createBranch", { folder: work, name: "index" }, AGENT);
        const marksBelowAuto = NodeFS.readdirSync(marks);
        const committed = yield* invoke(
          "git.commit",
          { folder: work, message: "Add search" },
          AUTO_AGENT,
        );
        return { commit, pull, switched, created, marksBelowAuto, committed };
      }),
    );

    expect(result.commit).toContain(
      "Committing runs this repository's hooks, which are shell commands, and this thread asks a person to approve those. Run `git commit` in your shell so the person can approve it, or ask them to raise the thread's access mode.",
    );
    expect(result.pull).toContain("Pulling runs this repository's hooks");
    expect(result.switched).toContain("Run `git switch main` in your shell");
    expect(result.created).toContain("Run `git switch -c ranking` in your shell");
    expect(result.marksBelowAuto).toEqual([]);
    expect(git(work, "branch", "--list", "index")).toBe("index");
    expect(git(work, "branch", "--list", "ranking")).toBe("");
    expect(result.committed).toMatchObject({ commit: { status: "created" } });
    expect(NodeFS.readdirSync(marks)).toContain("pre-commit");
  });

  it("stops a push when its caller goes away, ending Git without a terminal and freeing the checkout", async () => {
    const { root, work } = repositories(kernel.home);
    const signal = NodePath.join(root, "ssh-signal");
    NodeChildProcess.execFileSync("mkfifo", [signal]);
    const ssh = NodePath.join(root, "fake-ssh");
    NodeFS.writeFileSync(
      ssh,
      `#!/bin/sh\nexec 3>"$1"\necho "started $(cut -d' ' -f6 /proc/$$/stat 2>/dev/null)" >&3\ncat >/dev/null\n`,
    );
    NodeFS.chmodSync(ssh, 0o755);
    git(work, "remote", "set-url", "origin", "ssh://git.example.invalid/fsearch.git");
    git(work, "config", "core.sshCommand", `'${ssh}' '${signal}'`);
    NodeFS.writeFileSync(NodePath.join(work, "index.ts"), "export const search = 1;\n");
    git(work, "add", "index.ts");
    git(work, "commit", "-m", "Add search");

    const reader = NodeFS.createReadStream(signal, "utf8");
    const started = new Promise<string>((resolve) =>
      reader.once("data", (chunk) => resolve(String(chunk))),
    );
    const ended = new Promise<void>((resolve) => reader.once("end", () => resolve()));
    const pushing = kernel.fork(invoke("git.push", { folder: work }));
    const line = await started;
    await Effect.runPromise(Fiber.interrupt(pushing));
    await ended;
    const switched = await kernel.run(invoke("git.switch", { folder: work, name: "main" }));

    expect(line.startsWith("started")).toBe(true);
    if (process.platform === "linux") {
      const session = NodeFS.readFileSync(`/proc/${kernel.pid}/stat`, "utf8").split(" ")[5];
      expect(line.trim().split(" ")[1]).not.toBe(session);
    }
    expect(switched).toEqual({ refName: "main" });
  });

  it("says when a checkout with too many folders is watched only partly", async () => {
    const { work } = repositories(kernel.home);
    for (let index = 0; index <= 5_000; index++) {
      const folder = NodePath.join(work, `cache-${index}`);
      NodeFS.mkdirSync(folder);
      NodeFS.writeFileSync(NodePath.join(folder, "entry"), "");
    }
    const items = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        return yield* client["stream.subscribe"]({
          id: "git.status",
          input: { folder: work },
        }).pipe(
          Stream.take(2),
          Stream.map(({ item }) => item as StatusEvent),
          Stream.runCollect,
        );
      }),
    );

    expect([...items].map((item) => item._tag)).toEqual(["watch", "snapshot"]);
    expect(items[0]).toEqual({ _tag: "watch", coverage: "partial" });
  });

  it("tells a review of every edit, even one that keeps the counts or lies deep in a new folder", async () => {
    const { work } = repositories(kernel.home);
    const write = (path: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(work, path), text);
    write("README.md", "first\n");
    NodeFS.mkdirSync(NodePath.join(work, "new", "deep", "er"), { recursive: true });
    write("new/deep/er/note.md", "first\n");

    await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const items = yield* Queue.unbounded<unknown>();
        yield* client["stream.subscribe"]({ id: "git.edits", input: { folder: work } }).pipe(
          Stream.runForEach(({ item }) => Queue.offer(items, item)),
          Effect.forkScoped,
        );
        expect(yield* Queue.take(items)).toEqual({ coverage: "full" });
        const reads = Effect.gen(function* () {
          yield* Queue.take(items);
          const { sources } = (yield* invoke("git.diff", { folder: work })) as {
            readonly sources: ReadonlyArray<{ readonly diff: string }>;
          };
          return sources[0]!.diff;
        });
        write("README.md", "other\n");
        expect(yield* reads).toContain("+other");
        write("new/deep/er/note.md", "again\n");
        expect(yield* reads).toContain("+again");
      }),
    );
  });

  it("keeps every git command and stream from a link below full access", async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        const commands = (yield* client["command.list"]({})).filter(({ id }) =>
          id.startsWith("git."),
        );
        const streams = (yield* client["stream.list"]({})).filter(({ id }) =>
          id.startsWith("git."),
        );
        return [...commands, ...streams];
      }),
    );

    expect(result.length).toBeGreaterThan(10);
    expect(result.filter((entry) => entry.acceptsLinks === true)).toEqual([]);
  });

  it("refuses paths and names that leave the folder or repository it was given", async () => {
    const { root, bare, work } = repositories(kernel.home);
    const outside = NodePath.join(root, "notes");
    NodeFS.mkdirSync(outside);
    const sibling = `${work}-evil`;
    git(root, "init", "-b", "main", sibling);
    NodeFS.symlinkSync(outside, NodePath.join(work, "notes"));
    const other = NodePath.join(root, "other.git");
    git(root, "init", "--bare", "-b", "main", other);
    git(work, "remote", "add", "other", other);
    NodeFS.writeFileSync(NodePath.join(root, "outside.txt"), "outside\n");
    NodeFS.writeFileSync(NodePath.join(work, "index.ts"), "export const search = 1;\n");

    const result = await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* invoke("settings.set", {
          id: "git-folders.folders",
          value: [{ path: work, kind: "worktree" }],
        });
        const prefix = yield* refusal("git.refresh", { folder: sibling }, AGENT);
        const link = yield* refusal("git.refresh", { folder: NodePath.join(work, "notes") }, AGENT);
        const dots = yield* refusal("git.refresh", { folder: `${work}/../notes` }, AGENT);
        const stream = yield* client["stream.subscribe"]({
          id: "git.status",
          input: { folder: outside },
          caller: AGENT,
        }).pipe(Stream.runDrain, Effect.flip);
        const dashBranch = yield* refusal("git.createBranch", {
          folder: work,
          name: "--orphan",
        });
        const dashSwitch = yield* refusal("git.switch", { folder: work, name: "-f" });
        const files = yield* refusal("git.commit", {
          folder: work,
          message: "Outside",
          files: ["../outside.txt"],
        });
        const contents = yield* refusal(
          "git.fileContents",
          {
            folder: work,
            sourceKind: "working-tree",
            changeType: "new",
            baseRef: null,
            headRef: null,
            oldPath: "../outside.txt",
            newPath: "../outside.txt",
          },
          AGENT,
        );
        const pushed = yield* invoke("git.push", {
          folder: work,
          message: "Add search",
          remote: "other",
          refspec: "main:refs/heads/stolen",
        });
        return { prefix, link, dots, stream, dashBranch, dashSwitch, files, contents, pushed };
      }),
    );

    const outsideListed = "is not a project folder or a thread's worktree";
    expect(result.prefix).toContain(`${sibling} ${outsideListed}`);
    expect(result.link).toContain(outsideListed);
    expect(result.dots).toContain(outsideListed);
    expect(result.stream.message).toContain(`${outside} ${outsideListed}`);
    expect(result.dashBranch.length).toBeGreaterThan(0);
    expect(result.dashSwitch.length).toBeGreaterThan(0);
    expect(git(work, "branch", "--format=%(refname:short)")).toBe("main");
    expect(result.files).toContain(`../outside.txt is not a file in the repository at ${work}.`);
    expect(result.contents).toContain("resolves outside the review workspace");
    expect(result.pushed).toMatchObject({ push: { status: "pushed", branch: "main" } });
    expect(git(bare, "log", "-1", "--format=%s", "main")).toBe("Add search");
    expect(git(other, "for-each-ref")).toBe("");
  });
});

describe("git in threads' folders", () => {
  const scripted = { instanceId: "scripted", model: "scripted-model" };
  interface Created {
    readonly threadId: string;
    readonly worktreePath: string | null;
  }
  const createThread = (folder: string, workspace?: object) =>
    Effect.map(
      invoke("threads.create", {
        folder,
        modelSelection: scripted,
        accessMode: "full-access",
        ...(workspace === undefined ? {} : { workspace }),
      }),
      (created) => created as Created,
    );

  it("lets a thread's agent work in its worktree and nowhere else, and keeps a switch from under a running thread", async () => {
    const kernel = await startKernel("threads", "scripted");
    const { root, work } = repositories(kernel.home);
    const other = NodePath.join(root, "other");
    git(root, "init", "-b", "main", other);
    NodeFS.writeFileSync(NodePath.join(other, "a.txt"), "a\n");
    git(other, "add", "a.txt");
    git(other, "commit", "-m", "First");
    git(work, "branch", "ranking");
    git(work, "branch", "index");

    const result = await kernel.run(
      Effect.gen(function* () {
        yield* until((all) => active(all, "threads"));
        const own = yield* createThread(work);
        const worktree = own.worktreePath ?? "";
        NodeFS.writeFileSync(NodePath.join(worktree, "index.ts"), "export const search = 1;\n");
        const agent: Caller = { ...AGENT, thread: own.threadId };
        const status = (yield* invoke("git.refresh", { folder: worktree }, agent)) as {
          readonly hasWorkingTreeChanges: boolean;
        };
        const belowAuto = yield* refusal(
          "git.commit",
          { folder: worktree, message: "Add search" },
          agent,
        );
        yield* invoke(
          "git.commit",
          { folder: worktree, message: "Add search" },
          { ...agent, level: "auto" },
        );
        const committed = git(worktree, "log", "-1", "--format=%s");
        const outside = yield* refusal(
          "git.refresh",
          { folder: other },
          { ...agent, level: "auto" },
        );
        const second = (yield* createThread(work)).worktreePath ?? "";
        const reader: Caller = { ...agent, level: "read-only" };
        const held = {
          otherWorktree: yield* refusal("git.refresh", { folder: second }, reader),
          project: yield* refusal("git.refresh", { folder: work }, reader),
          streamOwn: yield* firstStatusItem(worktree, reader),
          streamProject: yield* Effect.flip(firstStatusItem(work, reader)),
          person: (yield* invoke(
            "git.refresh",
            { folder: second },
            { who: "person", level: "read-only" },
          )) as { readonly hasWorkingTreeChanges: boolean },
        };
        install(kernel.home, "git-folders");
        yield* until((all) => active(all, "git-folders"));
        yield* invoke("settings.set", {
          id: "git-folders.folders",
          value: [{ path: other, kind: "project" }],
        });
        const widened = yield* refusal("git.refresh", { folder: other }, reader);

        const inFolder = yield* createThread(work, { type: "folder" });
        yield* invoke("threads.send", {
          threadId: inFolder.threadId,
          text: "Index the home folder",
        });
        const turn = (yield* invoke("scripted.next-turn", { threadId: inFolder.threadId })) as {
          readonly turn: number;
        };
        const busy = yield* refusal("git.switch", { folder: work, name: "index" });
        const inWorktree = (yield* invoke("git.switch", {
          folder: worktree,
          name: "ranking",
        })) as { readonly refName: string };
        yield* invoke("scripted.complete", { turn: turn.turn });
        yield* invoke("threads.wait", { threadId: inFolder.threadId, timeoutSeconds: 60 });
        const switched = (yield* invoke("git.switch", { folder: work, name: "index" })) as {
          readonly refName: string;
        };
        return {
          status,
          belowAuto,
          committed,
          outside,
          held,
          widened,
          busy,
          inWorktree,
          switched,
        };
      }),
    );

    expect(result.status.hasWorkingTreeChanges).toBe(true);
    expect(result.belowAuto).toContain(
      "Committing runs this repository's hooks, which are shell commands, and this thread asks a person to approve those.",
    );
    expect(result.committed).toBe("Add search");
    expect(result.outside).toContain(
      `${other} is not a project folder or a thread's worktree, so Git commands cannot run there.`,
    );
    expect(result.held.otherWorktree).toContain("its own thread's folder");
    expect(result.held.project).toContain("its own thread's folder");
    expect(result.held.streamOwn).toBe("snapshot");
    expect(result.held.streamProject.message).toContain("its own thread's folder");
    expect(result.held.person.hasWorkingTreeChanges).toBe(false);
    expect(result.widened).toContain("its own thread's folder");
    expect(result.busy).toContain(
      `" is running in ${work}, so switching branches there would change its files under it.`,
    );
    expect(result.inWorktree.refName).toBe("ranking");
    expect(result.switched.refName).toBe("index");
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
        const threads = yield* invoke("threads.create", {
          folder: work,
          modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
          accessMode: "full-access",
        });
        return { watchingWhileOpen, commands, threads };
      }),
    );

    expect(result.watchingWhileOpen).toBe(true);
    expect(result.commands).toEqual([]);
    expect(result.threads).toMatchObject({ threadId: expect.any(String) });
    if (process.platform === "linux") {
      expect([...watchedInodes(kernel.pid)].filter((inode) => inodes.has(inode))).toEqual([]);
    }
  });
});
