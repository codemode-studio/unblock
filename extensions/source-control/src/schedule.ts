// The cadence of https://github.com/pingdotgg/t3code/blob/ecc3ba72778f1835c1d6df110f4080e387b8f282/apps/server/src/orchestration-v2/PullRequestSyncReactor.ts,
// applied to one pull request someone follows.

const SWEEP_MS = 60 * 1_000;
const QUIET_AFTER_MS = 30 * 60 * 1_000;
const QUIET_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
const SLOW_SYNC_INTERVAL_MS = 15 * 60 * 1_000;
const CLOSED_FINAL_AFTER_MS = 24 * 60 * 60 * 1_000;
const FAILED_READ_BACKOFF_MS = 60 * 1_000;

export interface Read {
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt: string;
  readonly closedAt: string | null;
  /** Whether one small request can tell that nothing changed since. */
  readonly glanced?: boolean;
}

/**
 * How long to wait before reading a pull request again, or null to stop: an
 * open one someone updated in the last half hour, or one a glance can check,
 * each minute, another quiet one every five, a closed one every fifteen, and never a merged one or one
 * closed a day ago.
 */
export const nextRead = (read: Read, now: number): number | null => {
  if (read.state === "merged") return null;
  if (read.state === "closed") {
    const closedAt = Date.parse(read.closedAt ?? "");
    return Number.isFinite(closedAt) && now - closedAt >= CLOSED_FINAL_AFTER_MS
      ? null
      : SLOW_SYNC_INTERVAL_MS;
  }
  if (read.glanced === true) return SWEEP_MS;
  const updatedAt = Date.parse(read.updatedAt);
  return Number.isFinite(updatedAt) && now - updatedAt >= QUIET_AFTER_MS
    ? QUIET_SYNC_INTERVAL_MS
    : SWEEP_MS;
};

/** The wait after a failed read: a minute, twice as long after each further failure, at most fifteen. */
export const backoff = (previous: number | undefined) =>
  previous === undefined ? FAILED_READ_BACKOFF_MS : Math.min(previous * 2, SLOW_SYNC_INTERVAL_MS);
