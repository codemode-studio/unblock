// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/vcs/gitNulFiles.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

// `> NUL` in a POSIX shell creates a real file on Windows that Git can neither open nor remove,
// which fails all of `git add` and `git clean`. Git matches a pathspec against every path, so
// exclude these files only after staging has failed on one.

/** Keep the wildcard: add fails on an ignored path that a literal pathspec names, even to exclude it. */
export const EXCLUDE_NUL_FILES = ":(exclude,icase,glob)**/nul";

export const isNulFileFailure = (stderr: string, platform: NodeJS.Platform) =>
  platform === "win32" && /["'/]nul["']/i.test(stderr);
