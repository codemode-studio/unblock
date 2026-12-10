// Stand-in for T3 Code's apps/server/src/pullRequest/PullRequestService.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Pull requests are not in this build; refreshing them after a turn does nothing.

import type { ProjectId } from "@ade/orchestration-contracts";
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
>()("ade/pullRequest/PullRequestService") {}

export const layer = Layer.succeed(PullRequestService, { refreshAfterTurn: () => Effect.void });
