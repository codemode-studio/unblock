// Stand-in for T3 Code's apps/server/src/textGeneration/TextGeneration.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// No text generation model is in this build, so a thread keeps its placeholder title.

import type { ProviderTextGeneration } from "@unblock/provider-core/server/textGeneration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class TextGeneration extends Context.Service<
  TextGeneration,
  Pick<ProviderTextGeneration, "generateThreadTitle">
>()("un/textGeneration/TextGeneration") {}

export const layer = Layer.succeed(TextGeneration, {
  generateThreadTitle: () => Effect.succeed({ title: "New thread" }),
});
