// Stand-in for T3 Code's apps/server/src/pullRequest/PullRequestService.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Pull requests are not in this build: refreshing them after a turn does nothing, none merges, and
// reading one fails.

import {
  type ProjectId,
  PullRequestOperationError,
  type PullRequestRef,
  type PullRequestSummary,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface PullRequestMergeEvent extends PullRequestRef {
  readonly mergedAt: string;
}

export class PullRequestService extends Context.Service<
  PullRequestService,
  {
    readonly summary: (
      input: PullRequestRef,
      options?: {
        readonly recoverTransientFailure?: boolean;
        readonly bypassCache?: boolean;
      },
    ) => Effect.Effect<PullRequestSummary, PullRequestOperationError>;
    readonly subscribeMerges: Effect.Effect<
      Stream.Stream<PullRequestMergeEvent>,
      never,
      Scope.Scope
    >;
    readonly subscribeRefreshes: Stream.Stream<number>;
    readonly refreshAfterTurn: (
      projectId: ProjectId,
      options?: { readonly pushed?: boolean },
    ) => Effect.Effect<void>;
  }
>()("un/pullRequest/PullRequestService") {}

export const layer = Layer.succeed(PullRequestService, {
  summary: () =>
    Effect.fail(
      new PullRequestOperationError({
        operation: "summary",
        detail: "Pull requests are not available in this build.",
      }),
    ),
  subscribeMerges: Effect.succeed(Stream.empty),
  subscribeRefreshes: Stream.empty,
  refreshAfterTurn: () => Effect.void,
});
