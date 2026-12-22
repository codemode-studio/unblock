// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/directoryEntries.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

/** Match the default string sort used by name-only directory listings. */
export const compareEntryNames = (a: FileSystem.DirectoryEntry, b: FileSystem.DirectoryEntry) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** For callers that probe a child path themselves. A link may lead to a directory. */
export const directoryCandidateNames = (entries: ReadonlyArray<FileSystem.DirectoryEntry>) =>
  entries
    .filter(({ type }) => type === "Directory" || type === "SymbolicLink" || type === "Unknown")
    .map(({ name }) => name);

/** Like stat, follows links. The directory listing already gives the type for ordinary entries. */
export const resolveEntryType = (
  fs: FileSystem.FileSystem,
  path: string,
  type: FileSystem.File.Type,
) =>
  type === "SymbolicLink" || type === "Unknown"
    ? fs.stat(path).pipe(Effect.map((info) => info.type))
    : Effect.succeed(type);
