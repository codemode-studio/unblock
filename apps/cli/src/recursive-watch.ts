/**
 * On Linux, Node's recursive `fs.watch` throws from inside its own event
 * handler when a watched folder is replaced by a file (ENOTDIR from `lstatSync`
 * in `internal/fs/recursive_watch`), which no listener can catch and which ends
 * the process. This backend watches each folder on its own instead, and turns
 * every error into a failure of the stream. On macOS every folder is watched
 * in a worker, as `worker-watch.ts` explains. Elsewhere Node's native recursive
 * watcher reports its errors as events, so it is kept.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const isGone = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const unlessGone = <A>(read: () => A) => {
  try {
    return read();
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
};

const watchError = (root: string) => (error: unknown) =>
  PlatformError.systemError({
    module: "FileSystem",
    _tag: "Unknown",
    method: "watch",
    pathOrDescriptor: root,
    description: error instanceof Error ? error.message : String(error),
    cause: error,
  });

const watchTree = (root: string, options?: FileSystem.WatchOptions) =>
  Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((queue) =>
    Effect.gen(function* () {
      const watchers = new Map<
        string,
        { readonly watcher: NodeFS.FSWatcher; readonly ino: number }
      >();
      const fail = (error: unknown) =>
        Queue.failCauseUnsafe(queue, Cause.fail(watchError(root)(error)));

      const unwatch = (directory: string) => {
        for (const [path, { watcher }] of watchers) {
          if (path === directory || path.startsWith(directory + NodePath.sep)) {
            watcher.close();
            watchers.delete(path);
          }
        }
      };

      const syncWatchers = (directory: string) => {
        const stats = unlessGone(() => NodeFS.lstatSync(directory));
        const current = watchers.get(directory);
        if (current !== undefined && stats?.isDirectory() && stats.ino === current.ino) return;
        if (directory === root && (current !== undefined || !stats?.isDirectory())) {
          throw new Error(`${root} was removed or replaced.`);
        }
        unwatch(directory);
        if (!stats?.isDirectory()) return;
        const watcher = unlessGone(() =>
          NodeFS.watch(directory, (event, name) => onEvent(directory, event, name)),
        );
        if (watcher === undefined) return;
        watcher.on("error", fail);
        watchers.set(directory, { watcher, ino: stats.ino });
        const entries = unlessGone(() => NodeFS.readdirSync(directory, { withFileTypes: true }));
        for (const entry of entries ?? []) {
          if (entry.isDirectory()) syncWatchers(NodePath.join(directory, entry.name));
        }
      };

      const onEvent = (directory: string, event: NodeFS.WatchEventType, name: string | null) => {
        try {
          syncWatchers(directory);
          if (name === null || !watchers.has(directory)) return;
          const path = NodePath.join(directory, name);
          syncWatchers(path);
          const exists = unlessGone(() => NodeFS.lstatSync(path)) !== undefined;
          const tag = !exists ? "Remove" : event === "change" ? "Update" : "Create";
          Queue.offerUnsafe(queue, { _tag: tag, path: NodePath.relative(root, path) });
        } catch (error) {
          fail(error);
        }
      };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const { watcher } of watchers.values()) watcher.close();
          watchers.clear();
        }),
      );
      yield* Effect.try({
        try: () => {
          syncWatchers(root);
          if (!watchers.has(root)) throw new Error(`${root} is not a folder.`);
        },
        catch: watchError(root),
      });
      options?.onReady?.();
    }),
  );

const inWorker = (path: string, options?: FileSystem.WatchOptions) =>
  Stream.unwrap(
    Effect.map(
      Effect.promise(() => import("./worker-watch.ts")),
      ({ watch }) => watch(path, options),
    ),
  );

export const layer = Layer.succeed(FileSystem.WatchBackend, {
  register: (path, stat, options) => {
    if (stat.type !== "Directory") return Option.none();
    if (process.platform === "darwin") return Option.some(inWorker(path, options));
    return process.platform === "linux" && options?.recursive === true
      ? Option.some(watchTree(path, options))
      : Option.none();
  },
});
