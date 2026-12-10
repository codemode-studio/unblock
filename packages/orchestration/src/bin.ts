// Stand-in for T3 Code's apps/server/src/bin.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// The server CLI is not in this build; only the worker process that empties a removed worktree is.

import { removeWorktreeContents } from "./vcs/worktreeContentsWorker.ts";

const [command, worktreePath] = process.argv.slice(2);
if (command !== "__remove-worktree-contents" || worktreePath === undefined) {
  process.stderr.write(`Unknown command: ${process.argv.slice(2).join(" ")}\n`);
  process.exitCode = 1;
} else {
  await removeWorktreeContents(worktreePath);
}
