// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/vcs/worktreeContentsWorker.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Deletes everything in a worktree but its `.git` file, one entry at a time, stopping at the first failure. */
export async function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs = (
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs")
  ).promises;
  for (const name of await fs.readdir(worktreePath)) {
    if (name !== ".git") await fs.rm(NodePath.join(worktreePath, name), { recursive: true });
  }
}
