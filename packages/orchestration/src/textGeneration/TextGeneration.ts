// Stand-in for T3 Code's apps/server/src/textGeneration/TextGeneration.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// The service only: host/OrchestrationRuntime.ts builds it from the agents that declare text generation.

import type { ProviderTextGeneration } from "@unblock/provider-core/server/textGeneration";
import * as Context from "effect/Context";

export class TextGeneration extends Context.Service<
  TextGeneration,
  Pick<ProviderTextGeneration, "generateThreadTitle">
>()("un/textGeneration/TextGeneration") {}
