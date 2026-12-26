import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Caller, fenced } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/folders";
import * as ThreadFolders from "@unblock/orchestration/host/thread-folders";
import { runningThreads, workingFolders } from "@unblock/orchestration/host/working-folders";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const realPath = (folder: string) => {
  try {
    return NodeFS.realpathSync(folder);
  } catch {
    return folder;
  }
};

const isWithin = (folder: string, parent: string) =>
  folder === parent || folder.startsWith(parent + NodePath.sep);

/** The real path of a folder, or of where it would be when it isn't there yet. */
const placeOf = (folder: string): string => {
  const parent = NodePath.dirname(folder);
  return NodeFS.existsSync(folder) || parent === folder
    ? realPath(folder)
    : NodePath.join(placeOf(parent), NodePath.basename(folder));
};

/** What Unblock keeps in its home: its spaces, with their extensions and data, its keys, access, logs and compiled code. */
const KEPT = ["spaces", "access", "identity", "secrets", "logs", "cache"];

/**
 * Whether a folder is Unblock's home or in what it keeps there, such as an extension or a bot's
 * memory. The threads' worktrees, kept there too, are not.
 */
export const privateIn = (home: string, worktrees: string) => (folder: string) => {
  const [real, root] = [placeOf(folder), realPath(home)];
  return (
    real === root ||
    (KEPT.some((name) => isWithin(real, NodePath.join(root, name))) &&
      !isWithin(real, placeOf(worktrees)))
  );
};

/**
 * Tells `git` the projects' root folders and the threads' worktrees, and which threads run in a
 * checkout. A thread's agent is held to its own thread's folder, and work from a link below full
 * access to the folders of the threads that link started.
 */
export const register = Effect.fnUntraced(function* (isPrivate: (folder: string) => boolean) {
  const sql = yield* SqlClient.SqlClient;
  const read = <A, E>(effect: Effect.Effect<ReadonlyArray<A>, E, SqlClient.SqlClient>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed((): ReadonlyArray<A> => []),
    );
  const heldTo = (caller: Caller) =>
    caller.thread !== undefined
      ? read(ThreadFolders.ofThread(caller.thread))
      : fenced(caller)
        ? read(ThreadFolders.ofLink(caller.origin.link))
        : Effect.undefined;
  const implementation: Folders.Implementation = {
    folders: read(workingFolders),
    running: (checkout) =>
      Effect.map(read(runningThreads), (threads) =>
        threads
          .filter((thread) => isWithin(realPath(thread.folder), checkout))
          .map((thread) => ({ thread: thread.threadId, title: thread.title })),
      ),
    heldTo,
    isPrivate,
  };
  yield* ExtensionPoint.contribute(Folders.point, {
    descriptor: { title: "Threads" },
    implementation,
  });
  return implementation;
});
