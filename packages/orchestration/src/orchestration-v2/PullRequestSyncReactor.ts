// Stand-in for T3 Code's apps/server/src/orchestration-v2/PullRequestSyncReactor.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Pull requests are not synced in this build; thread settlement reads only the cadence it shares with the sync.

export const QUIET_AFTER_MS = 30 * 60 * 1_000;
export const QUIET_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
