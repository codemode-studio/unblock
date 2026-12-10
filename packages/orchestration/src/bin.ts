// Stand-in for T3 Code's apps/server/src/bin.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// The server CLI is not in this build; only the worker process that empties a removed worktree is.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { removeWorktreeContents } from "./vcs/worktreeContentsWorker.ts";

/** Why `worktreePath` is not a linked worktree this worker may empty, or undefined when it is. */
const refusal = (worktreePath: string) => {
  if (NodePath.resolve(worktreePath) !== worktreePath) {
    return `${worktreePath} is not an absolute, normalized path.`;
  }
  const marker = NodeFS.lstatSync(NodePath.join(worktreePath, ".git"), { throwIfNoEntry: false });
  return marker?.isFile() === true
    ? undefined
    : `${worktreePath} is not a linked worktree: its .git is not a file.`;
};

const [command, worktreePath, ...rest] = process.argv.slice(2);
if (command !== "__remove-worktree-contents" || worktreePath === undefined || rest.length > 0) {
  process.stderr.write(`Unknown command: ${process.argv.slice(2).join(" ")}\n`);
  process.exitCode = 1;
} else {
  const refused = refusal(worktreePath);
  if (refused === undefined) {
    await removeWorktreeContents(worktreePath);
  } else {
    process.stderr.write(`Refusing to empty a folder: ${refused}\n`);
    process.exitCode = 1;
  }
}
