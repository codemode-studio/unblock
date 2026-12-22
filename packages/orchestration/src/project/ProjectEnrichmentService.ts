// Stand-in for T3 Code's apps/server/src/project/ProjectEnrichmentService.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// No repository identity is resolved in this build: every project reads as having none.

import type { RepositoryIdentity } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    readonly readRepositoryIdentity: (
      workspaceRoot: string,
    ) => Effect.Effect<RepositoryIdentity | null>;
    readonly refreshRepositoryIdentity: (workspaceRoot: string) => Effect.Effect<void>;
  }
>()("un/project/ProjectEnrichmentService") {}

export const layer = Layer.succeed(ProjectEnrichmentService, {
  readRepositoryIdentity: () => Effect.succeed(null),
  refreshRepositoryIdentity: () => Effect.void,
});
