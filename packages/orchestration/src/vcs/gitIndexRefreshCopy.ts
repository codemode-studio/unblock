// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/vcs/gitIndexRefreshCopy.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { releaseIndexLock } from "./gitIndexLock.ts";

// A copy keeps the mtime of the index it was made from, so only its name can tell its age.
export const indexRefreshCopyPath = (indexPath: string, createdAt: number, id: number) =>
  `${indexPath}.un-refresh-${createdAt}-${process.pid}-${id}`;

/**
 * When the copy that `name`, or the lock beside it, belongs to was made; null for any other file.
 * Older servers wrote no time: their names (`-<pid>-<id>` or no suffix) read as long ago.
 */
export const indexRefreshCreatedAt = (name: string): number | null => {
  const match = /^index\.un-refresh(?:-(\d+)-\d+(?:-\d+)?)?(?:\.lock)?$/.exec(name);
  return match === null ? null : Number(match[1] ?? 0);
};

// A force-killed Git cannot remove its own lock. Untraced: the refresh has the span.
export const removeIndexRefreshCopy = Effect.fnUntraced(function* (copyPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* Effect.all(
    [
      fileSystem.remove(copyPath, { force: true }).pipe(Effect.ignore),
      releaseIndexLock(`${copyPath}.lock`),
    ],
    { concurrency: "unbounded", discard: true },
  );
});
