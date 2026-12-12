import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Caller, fenced } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/Folders";
import * as ThreadFolders from "@unblock/orchestration/host/threadFolders";
import { runningThreads, workingFolders } from "@unblock/orchestration/host/workingFolders";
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

/**
 * Tells `git` the projects' root folders and the threads' worktrees, and which threads run in a
 * checkout. A thread's agent is held to its own thread's folder; work from a link below full
 * access to the folders of the threads that link started, and for reading also to
 * threads.linkFolders.
 */
export const register = (linkFolders: Effect.Effect<ReadonlyArray<string>>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const read = <A, E>(effect: Effect.Effect<ReadonlyArray<A>, E, SqlClient.SqlClient>) =>
      effect.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed((): ReadonlyArray<A> => []),
      );
    const heldTo = (caller: Caller, use: Folders.Use) =>
      Effect.gen(function* () {
        if (caller.thread !== undefined) return yield* read(ThreadFolders.ofThread(caller.thread));
        if (!fenced(caller)) return undefined;
        const own = yield* read(ThreadFolders.ofLink(caller.origin.link));
        return use === "write" ? own : [...own, ...(yield* linkFolders)];
      });
    const implementation: Folders.Implementation = {
      folders: read(workingFolders),
      running: (checkout) =>
        Effect.map(read(runningThreads), (threads) =>
          threads
            .filter((thread) => isWithin(realPath(thread.folder), checkout))
            .map((thread) => ({ thread: thread.threadId, title: thread.title })),
        ),
      heldTo,
    };
    yield* ExtensionPoint.contribute(Folders.point, {
      descriptor: { title: "Threads" },
      implementation,
    });
    return implementation;
  });
