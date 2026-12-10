// Stand-in for T3 Code's apps/server/src/vcs/VcsDriver.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Only the checkpoint ref prefix and range type the checkpoint code names; no VCS driver is in this build.

export const CHECKPOINT_REFS_PREFIX = "refs/ade/orchestration-v2/checkpoints";

export interface VcsCheckpointRange {
  readonly from: string;
  readonly to: string;
  readonly fromCapturedAt: string;
  readonly startHead: string;
  readonly endHead: string;
  readonly unchanged: boolean;
}
