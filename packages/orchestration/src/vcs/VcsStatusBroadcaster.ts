// Stand-in for T3 Code's apps/server/src/vcs/VcsStatusBroadcaster.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Repository status is not tracked in this build; refreshes fail as unavailable.

import {
  GitCommandError,
  type GitManagerServiceError,
  type VcsRefreshStatusResult,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class VcsStatusBroadcaster extends Context.Service<
  VcsStatusBroadcaster,
  {
    readonly refreshStatus: (
      cwd: string,
      options?: { readonly localOnly?: boolean },
    ) => Effect.Effect<VcsRefreshStatusResult, GitManagerServiceError>;
    readonly refreshLocalStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly refreshPullRequestStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
  }
>()("un/vcs/VcsStatusBroadcaster") {}

const unavailable = (operation: string, cwd: string) =>
  Effect.fail(
    new GitCommandError({
      operation,
      command: "git",
      cwd,
      detail: "Repository status is not available in this build.",
    }),
  );

export const layer = Layer.succeed(VcsStatusBroadcaster, {
  refreshStatus: (cwd) => unavailable("VcsStatusBroadcaster.refreshStatus", cwd),
  refreshLocalStatus: (cwd) => unavailable("VcsStatusBroadcaster.refreshLocalStatus", cwd),
  refreshPullRequestStatus: () => Effect.succeed(null),
});
