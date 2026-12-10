// Stand-in for T3 Code's apps/server/src/preview/Manager.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Previews are not in this build, so a thread has none to close.

import type { PreviewCloseInput } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class PreviewManager extends Context.Service<
  PreviewManager,
  { readonly close: (input: PreviewCloseInput) => Effect.Effect<void> }
>()("ade/preview/Manager/PreviewManager") {}

export const layer = Layer.succeed(PreviewManager, { close: () => Effect.void });
