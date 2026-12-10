// Stand-in for T3 Code's apps/server/src/textGeneration/TextGeneration.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No text generation model is in this build, so a thread keeps its placeholder title.

import type { ProviderTextGeneration } from "@ade/provider-core/server/textGeneration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class TextGeneration extends Context.Service<
  TextGeneration,
  Pick<ProviderTextGeneration, "generateThreadTitle">
>()("ade/textGeneration/TextGeneration") {}

export const layer = Layer.succeed(TextGeneration, {
  generateThreadTitle: () => Effect.succeed({ title: "New thread" }),
});
