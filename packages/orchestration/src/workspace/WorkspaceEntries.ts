// Stand-in for T3 Code's apps/server/src/workspace/WorkspaceEntries.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// The workspace file index is not in this build; refreshing it does nothing.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  { readonly refresh: (cwd: string, mode?: "passive") => Effect.Effect<void> }
>()("ade/workspace/WorkspaceEntries") {}

export const layer = Layer.succeed(WorkspaceEntries, { refresh: () => Effect.void });
