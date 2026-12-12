// Stand-in for T3 Code's apps/server/src/project/ManagedProjectFolders.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Scratch folders for threads without a project are not made in this build; only where they would live.

import type * as Path from "effect/Path";

export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");
