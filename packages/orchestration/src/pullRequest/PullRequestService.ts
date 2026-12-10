// Stand-in for T3 Code's apps/server/src/pullRequest/PullRequestService.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Pull requests are not in this build; refreshing them after a turn does nothing.

import type { ProjectId } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class PullRequestService extends Context.Service<
  PullRequestService,
  {
    readonly refreshAfterTurn: (
      projectId: ProjectId,
      options?: { readonly pushed?: boolean },
    ) => Effect.Effect<void>;
  }
>()("un/pullRequest/PullRequestService") {}

export const layer = Layer.succeed(PullRequestService, { refreshAfterTurn: () => Effect.void });
