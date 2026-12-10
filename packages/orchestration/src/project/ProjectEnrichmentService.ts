// Stand-in for T3 Code's apps/server/src/project/ProjectEnrichmentService.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No repository identity is resolved in this build: every project reads as having none.

import type { RepositoryIdentity } from "@ade/orchestration-contracts";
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
>()("ade/project/ProjectEnrichmentService") {}

export const layer = Layer.succeed(ProjectEnrichmentService, {
  readRepositoryIdentity: () => Effect.succeed(null),
  refreshRepositoryIdentity: () => Effect.void,
});
