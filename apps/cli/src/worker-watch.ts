/**
 * On macOS, Node's `fs.watch` of a folder goes through FSEvents. Closing one
 * waits for the system's file event service, half a minute when that is busy,
 * so no folder is watched on the kernel's own thread. libuv also keeps one
 * FSEvents stream per event loop, which it recreates whenever any watcher
 * on that loop starts or stops; a write in that gap is never reported. A
 * worker thread has its own loop, so a watch held there loses nothing to the
 * other watchers in the kernel. FSEvents also starts that stream after
 * `fs.watch` returns, so a watch asked to be `delivering` reports ready only once
 * the stream delivers the change it makes by setting the folder's mode to the
 * mode it has. Any other is ready once it is open, however slow that service is.
 */
import { Worker } from "node:worker_threads";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

type WatchMessage =
  | { readonly _tag: "Ready" }
  | { readonly _tag: "Create" | "Update" | "Remove"; readonly path: string }
  | { readonly _tag: "Failed"; readonly message: string };

const TERMINATE_LIMIT = "1 second";

const watchInWorker = () => {
  const NodeFS = process.getBuiltinModule("node:fs");
  const NodePath = process.getBuiltinModule("node:path");
  const { parentPort } = process.getBuiltinModule("node:worker_threads");
  const root = process.argv[2];
  const recursive = process.argv.includes("recursive");
  const delivering = process.argv.includes("delivering");
  if (root === undefined || parentPort === null) {
    throw new Error("The watch worker runs in a worker thread, given the folder to watch.");
  }
  const post = (message: WatchMessage) => parentPort.postMessage(message, []);
  const fail = (error: unknown) => {
    post({ _tag: "Failed", message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  };
  const folder = () => {
    const stats = NodeFS.statSync(root, { throwIfNoEntry: false });
    return stats?.isDirectory() ? stats.ino : undefined;
  };
  let probing: ReturnType<typeof setInterval> | undefined;
  const ready = () => {
    clearInterval(probing);
    probing = undefined;
    post({ _tag: "Ready" });
  };
  const probe = () => {
    try {
      NodeFS.chmodSync(root, NodeFS.statSync(root).mode & 0o7777);
    } catch (error) {
      fail(error);
    }
  };
  try {
    const ino = folder();
    if (ino === undefined) throw new Error(`${root} is not a folder.`);
    const watcher = NodeFS.watch(root, { recursive }, (event, name) => {
      try {
        if (folder() !== ino) throw new Error(`${root} was removed or replaced.`);
        if (probing !== undefined) return ready();
        if (!name) return;
        if (event === "change") return post({ _tag: "Update", path: name });
        const exists = NodeFS.lstatSync(NodePath.join(root, name), { throwIfNoEntry: false });
        post({ _tag: exists === undefined ? "Remove" : "Create", path: name });
      } catch (error) {
        fail(error);
      }
    });
    watcher.on("error", fail);
    if (!delivering || process.platform !== "darwin") return ready();
    probing = setInterval(probe, 100);
    probe();
  } catch (error) {
    fail(error);
  }
};

/** Run from its text, the worker loads no module of ours, so never Node's TypeScript stripper, which doubles a worker's memory. */
const workerSource = `(${String(watchInWorker)})();`;

export const watch = (
  directory: string,
  options?: FileSystem.WatchOptions & { readonly delivering?: boolean },
) =>
  Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const fail = (description: string, cause?: unknown) =>
          Queue.failCauseUnsafe(
            queue,
            Cause.fail(
              PlatformError.systemError({
                module: "FileSystem",
                _tag: "Unknown",
                method: "watch",
                pathOrDescriptor: directory,
                description,
                cause,
              }),
            ),
          );
        const worker = new Worker(workerSource, {
          eval: true,
          argv: [
            directory,
            ...(options?.recursive === true ? ["recursive"] : []),
            ...(options?.delivering === true ? ["delivering"] : []),
          ],
        });
        worker.unref();
        worker.on("message", (message: WatchMessage) => {
          if (message._tag === "Ready") options?.onReady?.();
          else if (message._tag === "Failed") fail(message.message);
          else Queue.offerUnsafe(queue, message);
        });
        worker.on("error", (error) => fail(error.message, error));
        worker.on("exit", (code) => fail(`The watch worker exited with code ${code}.`));
        return worker;
      }),
      (worker) =>
        Effect.promise(() => worker.terminate()).pipe(Effect.timeoutOption(TERMINATE_LIMIT)),
    ),
  );
