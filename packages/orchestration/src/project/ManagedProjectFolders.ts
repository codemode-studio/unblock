// Stand-in for T3 Code's apps/server/src/project/ManagedProjectFolders.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Scratch folders for threads without a project are not made in this build; only where they would live.

import type * as Path from "effect/Path";

export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");
