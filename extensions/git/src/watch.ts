import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type * as GitVcsDriver from "@unblock/orchestration/vcs/GitVcsDriver";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

const QUIET = Duration.millis(200);
const LONGEST_WAIT = Duration.seconds(3);
const MAX_DIRECTORIES = 5_000;
/** macOS reports nothing that changes in the first moments after a watch starts. */
const UNREPORTED = Duration.millis(100);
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

/** How much of a checkout is watched: all of it, only part, or none, so its status may be out of date. */
export const Coverage = Schema.Literals(["full", "partial", "none"]);
export type Coverage = typeof Coverage.Type;

const LIMITS = new Set(["ENOSPC", "EMFILE", "ENFILE"]);

interface Layout {
  readonly root: string;
  readonly gitDirectories: ReadonlyArray<string>;
  readonly refsDirectory: string;
}

type Kind = "working" | "git" | "refs";

interface Event {
  readonly rescan: boolean;
}

/** Whether each folder is watched along with all it holds, as macOS does it, rather than on its own. */
const WHOLE_TREES = process.platform === "darwin";

/** The folders of `directories` that none of the others holds. */
const outermost = (directories: ReadonlyMap<string, Kind>) =>
  [...directories.keys()].filter((directory) => {
    let parent = NodePath.dirname(directory);
    while (parent !== NodePath.dirname(parent)) {
      if (directories.has(parent)) return false;
      parent = NodePath.dirname(parent);
    }
    return true;
  });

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
 * calls `changed` once the files have been quiet for `QUIET`, or every
 * `LONGEST_WAIT` while they never are. `coverage` says how much is watched.
 */
export const watchCheckout = (
  driver: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  changed: Effect.Effect<void>,
  coverage: SubscriptionRef.SubscriptionRef<Coverage>,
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
      Effect.all(
        [
          git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
          git(["ls-files", "-z", "--others", "--exclude-standard", "--directory"]),
        ],
        { concurrency: "unbounded" },
      ),
      (listings) => {
        const directories = new Set([root]);
        for (const file of listings.flatMap((listed) => listed?.stdout.split("\0") ?? [])) {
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
          if (directories.size > MAX_DIRECTORIES)
            return { directories: new Set([root]), all: false };
        }
        return { directories, all: true };
      },
    );

  return Effect.gen(function* () {
    const events = yield* Queue.unbounded<Event>();
    const watchers = new Map<string, NodeFS.FSWatcher>();
    const fs = yield* FileSystem.FileSystem;
    const trees = yield* FiberMap.make<string>();
    let wanted = new Map<string, Kind>();
    const limited = new Set<string>();
    let warned = false;
    const warnOnce = (reason: string) =>
      Effect.suspend(() => {
        if (warned) return Effect.void;
        warned = true;
        return Effect.logWarning(
          `Git status for ${cwd} is no longer watched in full: ${reason}. It may be out of date until it is refreshed.`,
        );
      });
    const notice = (kind: Kind, file: string, renamed: boolean) => {
      if (kind === "working" && file === ".git") return;
      if (kind === "git" && !STATE_IN_GIT_DIRECTORY.has(file)) return;
      if (kind === "refs" && file.endsWith(".lock")) return;
      Queue.offerUnsafe(events, { rescan: renamed && kind !== "git" });
    };
    const watchTree = (tree: string) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        yield* Deferred.await(ready).pipe(
          Effect.andThen(Effect.sleep(UNREPORTED)),
          Effect.andThen(Queue.offer(events, { rescan: false })),
          Effect.forkScoped,
        );
        yield* fs
          .watch(tree, {
            recursive: true,
            onReady: () => Deferred.doneUnsafe(ready, Exit.void),
          })
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                const path = NodePath.join(tree, event.path);
                const kind = wanted.get(NodePath.dirname(path));
                if (kind !== undefined) {
                  notice(kind, NodePath.basename(path), event._tag !== "Update");
                }
              }),
            ),
          );
      }).pipe(Effect.scoped, Effect.ignore);
    const watch = (directory: string, kind: Kind) => {
      if (watchers.has(directory)) return;
      try {
        const watcher = NodeFS.watch(directory, { persistent: false }, (type, name) =>
          notice(kind, name?.toString() ?? "", type === "rename"),
        );
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(directory);
        });
        watchers.set(directory, watcher);
      } catch (error) {
        if (error instanceof Error && "code" in error && typeof error.code === "string") {
          if (LIMITS.has(error.code)) limited.add(error.code);
        }
      }
    };
    const closeAll = Effect.suspend(() => {
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      return FiberMap.clear(trees);
    });
    yield* Effect.addFinalizer(() => closeAll);

    const rescan = Effect.gen(function* () {
      const layout = yield* readLayout;
      if (layout === null) {
        yield* closeAll;
        return yield* SubscriptionRef.set(coverage, "full");
      }
      const found = new Map<string, Kind>();
      const working = yield* workingDirectories(layout.root);
      for (const directory of working.directories) found.set(directory, "working");
      for (const directory of layout.gitDirectories) found.set(directory, "git");
      for (const directory of subdirectories(layout.refsDirectory, MAX_DIRECTORIES)) {
        found.set(directory, "refs");
      }
      wanted = found;
      limited.clear();
      if (WHOLE_TREES) {
        const roots = outermost(wanted);
        for (const [tree] of trees) {
          if (!roots.includes(tree)) yield* FiberMap.remove(trees, tree);
        }
        for (const tree of roots) {
          yield* FiberMap.run(trees, tree, watchTree(tree), { onlyIfMissing: true });
        }
      } else {
        for (const [directory, watcher] of watchers) {
          if (wanted.has(directory)) continue;
          watcher.close();
          watchers.delete(directory);
        }
        for (const [directory, kind] of wanted) watch(directory, kind);
      }
      if (!working.all) {
        yield* warnOnce(`it has more than ${MAX_DIRECTORIES} folders, so only its top folder is`);
      }
      if (limited.size > 0) {
        yield* warnOnce(
          `the system's limit on watched files was reached (${[...limited].join(", ")})`,
        );
      }
      yield* SubscriptionRef.set(
        coverage,
        watchers.size === 0 && !WHOLE_TREES
          ? "none"
          : working.all && limited.size === 0
            ? "full"
            : "partial",
      );
    });

    const settled = Effect.gen(function* () {
      let rescans = (yield* Queue.take(events)).rescan;
      const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(LONGEST_WAIT);
      while (true) {
        const left = until - (yield* Clock.currentTimeMillis);
        if (left <= 0) return rescans;
        const next = yield* Queue.take(events).pipe(
          Effect.timeoutOption(Math.min(left, Duration.toMillis(QUIET))),
        );
        if (Option.isNone(next)) return rescans;
        rescans ||= next.value.rescan;
      }
    });

    yield* rescan;
    yield* settled.pipe(
      Effect.flatMap((rescans) => Effect.andThen(rescans ? rescan : Effect.void, changed)),
      Effect.forever,
      Effect.forkScoped,
    );
  });
};

interface Watched {
  readonly coverage: SubscriptionRef.SubscriptionRef<Coverage>;
  /** How often the checkout has changed, counting the start of the watch as the first time. */
  readonly edits: SubscriptionRef.SubscriptionRef<number>;
}

/**
 * One watch per checkout, however many subscribers want it, closed when the
 * last leaves. `retain` gives how much of it is watched and each change to it.
 */
export const makeWatches = (
  driver: GitVcsDriver.GitVcsDriver["Service"],
  changed: (cwd: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const parent = yield* Effect.scope;
    const active = new Map<string, Watched & { users: number; scope: Scope.Closeable }>();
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
      Effect.gen(function* () {
        const watched: Watched = {
          coverage: yield* SubscriptionRef.make<Coverage>("full"),
          edits: yield* SubscriptionRef.make(0),
        };
        const entry = active.get(cwd);
        if (entry !== undefined) {
          entry.users += 1;
          return entry;
        }
        const scope = Scope.forkUnsafe(parent);
        active.set(cwd, { users: 1, scope, ...watched });
        const edited = SubscriptionRef.update(watched.edits, (edits) => edits + 1);
        yield* watchCheckout(
          driver,
          cwd,
          Effect.andThen(edited, changed(cwd)),
          watched.coverage,
        ).pipe(Effect.provideService(Scope.Scope, scope));
        yield* edited;
        return watched;
      });
    return {
      retain: (cwd: string) => Effect.acquireRelease(acquire(cwd), () => release(cwd)),
    };
  });
