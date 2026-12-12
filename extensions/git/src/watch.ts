import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const SETTLE = Duration.millis(100);
const MAX_DIRECTORIES = 5_000;
const STATE_IN_GIT_DIRECTORY = new Set([
  "HEAD",
  "index",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "packed-refs",
  "rebase-merge",
  "rebase-apply",
]);

interface Layout {
  readonly root: string;
  readonly gitDirectories: ReadonlyArray<string>;
  readonly refsDirectory: string;
}

interface Event {
  readonly rescan: boolean;
}

const subdirectories = (directory: string, limit: number): Array<string> => {
  const found: Array<string> = [];
  const visit = (current: string) => {
    if (found.length >= limit) return;
    found.push(current);
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) visit(NodePath.join(current, entry.name));
    }
  };
  visit(directory);
  return found;
};

/**
 * Keeps one checkout's status current without polling its files: watches the
 * folders Git tracks or would add, the checkout's Git folder and its refs, and
 * calls `changed` once the files settle after a change.
 */
export const watchCheckout = (
  driver: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  changed: Effect.Effect<void>,
) => {
  const git = (args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "git.watch", cwd, args, allowNonZeroExit: true })
      .pipe(Effect.orElseSucceed(() => null));

  const readLayout = Effect.gen(function* () {
    const paths = yield* git([
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
    ]);
    if (paths === null || paths.exitCode !== 0) return null;
    const [root, gitDirectory, common] = paths.stdout.trim().split("\n");
    if (root === undefined || gitDirectory === undefined || common === undefined) return null;
    const commonDirectory = NodePath.resolve(cwd, common);
    return {
      root,
      gitDirectories: [...new Set([gitDirectory, commonDirectory])],
      refsDirectory: NodePath.join(commonDirectory, "refs"),
    } satisfies Layout;
  });

  const workingDirectories = (root: string) =>
    Effect.map(
      git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--directory"]),
      (listed) => {
        const directories = new Set([root]);
        for (const file of listed?.stdout.split("\0") ?? []) {
          if (file.length === 0) continue;
          const relative = file.endsWith("/") ? file.slice(0, -1) : NodePath.dirname(file);
          let current = relative;
          while (
            current !== "." &&
            current !== "" &&
            !directories.has(NodePath.join(root, current))
          ) {
            directories.add(NodePath.join(root, current));
            current = NodePath.dirname(current);
          }
          if (directories.size > MAX_DIRECTORIES) return new Set([root]);
        }
        return directories;
      },
    );

  return Effect.gen(function* () {
    const events = yield* Queue.unbounded<Event>();
    const watchers = new Map<string, NodeFS.FSWatcher>();
    const watch = (directory: string, kind: "working" | "git" | "refs") => {
      if (watchers.has(directory)) return;
      try {
        const watcher = NodeFS.watch(directory, { persistent: false }, (type, name) => {
          const file = name?.toString() ?? "";
          if (kind === "working" && file === ".git") return;
          if (kind === "git" && !STATE_IN_GIT_DIRECTORY.has(file)) return;
          if (kind === "refs" && file.endsWith(".lock")) return;
          Queue.offerUnsafe(events, { rescan: type === "rename" && kind !== "git" });
        });
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(directory);
        });
        watchers.set(directory, watcher);
      } catch {
        return;
      }
    };
    const closeAll = Effect.sync(() => {
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    });
    yield* Effect.addFinalizer(() => closeAll);

    const rescan = Effect.gen(function* () {
      const layout = yield* readLayout;
      if (layout === null) return yield* closeAll;
      const wanted = new Map<string, "working" | "git" | "refs">();
      for (const directory of yield* workingDirectories(layout.root)) {
        wanted.set(directory, "working");
      }
      for (const directory of layout.gitDirectories) wanted.set(directory, "git");
      for (const directory of subdirectories(layout.refsDirectory, MAX_DIRECTORIES)) {
        wanted.set(directory, "refs");
      }
      yield* Effect.sync(() => {
        for (const [directory, watcher] of watchers) {
          if (wanted.has(directory)) continue;
          watcher.close();
          watchers.delete(directory);
        }
        for (const [directory, kind] of wanted) watch(directory, kind);
      });
    });

    yield* rescan;
    yield* Stream.fromQueue(events).pipe(
      Stream.groupedWithin(Number.MAX_SAFE_INTEGER, SETTLE),
      Stream.mapEffect(
        (batch) =>
          Effect.andThen(batch.some((event) => event.rescan) ? rescan : Effect.void, changed),
        { concurrency: 1 },
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  });
};

/** One watch per folder, however many subscribers want it, closed when the last leaves. */
export const makeWatches = (
  driver: GitVcsDriver.GitVcsDriver["Service"],
  changed: (cwd: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const parent = yield* Effect.scope;
    const active = new Map<string, { users: number; scope: Scope.Closeable }>();
    const release = (cwd: string) =>
      Effect.suspend(() => {
        const entry = active.get(cwd);
        if (entry === undefined) return Effect.void;
        entry.users -= 1;
        if (entry.users > 0) return Effect.void;
        active.delete(cwd);
        return Scope.close(entry.scope, Exit.void);
      });
    const acquire = (cwd: string) =>
      Effect.suspend(() => {
        const entry = active.get(cwd);
        if (entry !== undefined) {
          entry.users += 1;
          return Effect.void;
        }
        const scope = Scope.forkUnsafe(parent);
        active.set(cwd, { users: 1, scope });
        return watchCheckout(driver, cwd, changed(cwd)).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      });
    return {
      retain: (cwd: string) => Effect.acquireRelease(acquire(cwd), () => release(cwd)),
    };
  });
