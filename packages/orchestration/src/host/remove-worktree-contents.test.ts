import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

const BIN = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

/** Runs the worker the way removal does, and gives its exit code. */
const emptyWorktree = (mark: string, path: string, cwd?: string) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [BIN, "__remove-worktree-contents", path, mark, String(process.pid)],
    { stdio: "ignore", ...(cwd === undefined ? {} : { cwd }) },
  ).status;

const contents = (folder: string) => NodeFS.readdirSync(folder).toSorted();

/** A folder with a file and a subfolder, and `.git` made by `makeGit`. */
const folderWith = (root: string, name: string, makeGit: (gitPath: string) => void) => {
  const folder = NodePath.join(root, name);
  NodeFS.mkdirSync(NodePath.join(folder, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "README.md"), "# readme\n");
  NodeFS.writeFileSync(NodePath.join(folder, "src", "index.ts"), "");
  makeGit(NodePath.join(folder, ".git"));
  return folder;
};

it("removes only a linked worktree named by an absolute, normalized path", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-contents-"));
  const mark = NodePath.join(root, "un-removing");
  try {
    const linked = folderWith(root, "linked", (gitPath) =>
      NodeFS.writeFileSync(gitPath, "gitdir: /elsewhere/.git/worktrees/linked\n"),
    );
    const checkout = folderWith(root, "checkout", (gitPath) => NodeFS.mkdirSync(gitPath));
    const plain = folderWith(root, "plain", () => undefined);
    const refused = {
      checkout: emptyWorktree(mark, checkout),
      plain: emptyWorktree(mark, plain),
      relative: emptyWorktree(mark, "linked", root),
      unnormalized: emptyWorktree(mark, `${checkout}/../linked`),
    };
    const before = contents(linked);
    const emptied = emptyWorktree(mark, linked);

    expect({
      refused,
      kept: [contents(checkout), contents(plain), before],
      emptied,
      after: NodeFS.existsSync(linked),
    }).toEqual({
      refused: { checkout: 1, plain: 1, relative: 1, unnormalized: 1 },
      kept: [
        [".git", "README.md", "src"],
        ["README.md", "src"],
        [".git", "README.md", "src"],
      ],
      emptied: 0,
      after: false,
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
