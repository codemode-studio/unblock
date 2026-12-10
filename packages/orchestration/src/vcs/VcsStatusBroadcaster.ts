// Stand-in for T3 Code's apps/server/src/vcs/VcsStatusBroadcaster.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Repository status is not tracked in this build; refreshes fail as unavailable.

import {
  GitCommandError,
  type GitManagerServiceError,
  type VcsRefreshStatusResult,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
} from "@ade/orchestration-contracts";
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
>()("ade/vcs/VcsStatusBroadcaster") {}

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
