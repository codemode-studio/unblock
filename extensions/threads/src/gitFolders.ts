import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Folders from "@unblock/extension-git/Folders";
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

/** Tells `git` the projects' root folders and the threads' worktrees, and which threads run in a checkout. */
export const register = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed(() => []),
    );
  yield* ExtensionPoint.contribute(Folders.point, {
    descriptor: { title: "Threads" },
    implementation: {
      folders: read(workingFolders),
      running: (checkout) =>
        Effect.map(read(runningThreads), (threads) =>
          threads
            .filter((thread) => isWithin(realPath(thread.folder), checkout))
            .map((thread) => ({ thread: thread.threadId, title: thread.title })),
        ),
    },
  });
});
