// Stand-in for T3 Code's apps/server/src/workspace/WorkspacePaths.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// The projects extension owns workspace paths; only the check a session start makes is kept.

import type * as PlatformError from "effect/PlatformError";

/**
 * A `stat` failure that leaves nothing to work in: the folder is gone, or its drive is. Windows
 * reports a disconnected mapped drive as UNKNOWN or a socket error, which Effect tags `Unknown`.
 */
export const isUnreachableFolder = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" || error.reason._tag === "Unknown";
