// Stand-in for T3 Code's apps/server/src/provider/ModelManifest.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No model manifest is fetched or bundled in this build, so it carries no compatibility advisories.

import type {
  ProviderDriverKind,
  ServerProviderCompatibilityAdvisory,
} from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface ModelManifestData {
  readonly version: 1;
}

export class ModelManifest extends Context.Service<
  ModelManifest,
  { readonly current: Effect.Effect<ModelManifestData> }
>()("t3/provider/ModelManifest") {}

export const providerCompatibility = (
  _manifest: ModelManifestData,
  _driver: ProviderDriverKind,
  _version: string | null,
): ServerProviderCompatibilityAdvisory | undefined => undefined;

export const layer = Layer.succeed(ModelManifest, {
  current: Effect.succeed({ version: 1 as const }),
});

export const layerTest = layer;
