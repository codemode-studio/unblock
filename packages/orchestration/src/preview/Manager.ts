// Stand-in for T3 Code's apps/server/src/preview/Manager.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Previews are not in this build, so a thread has none to close.

import type { PreviewCloseInput } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class PreviewManager extends Context.Service<
  PreviewManager,
  { readonly close: (input: PreviewCloseInput) => Effect.Effect<void> }
>()("un/preview/Manager/PreviewManager") {}

export const layer = Layer.succeed(PreviewManager, { close: () => Effect.void });
