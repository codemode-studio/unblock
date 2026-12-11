// Stand-in for T3 Code's apps/server/src/textGeneration/TextGeneration.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// The service only: host/OrchestrationRuntime.ts builds it from the agents that declare text generation.

import type { ProviderTextGeneration } from "@unblock/provider-core/server/textGeneration";
import * as Context from "effect/Context";

export class TextGeneration extends Context.Service<
  TextGeneration,
  Pick<ProviderTextGeneration, "generateThreadTitle">
>()("un/textGeneration/TextGeneration") {}
