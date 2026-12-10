// Stand-in for T3 Code's apps/server/src/provider/ProviderRegistry.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Provider status probing is not in this build; the registry has no methods yet.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class ProviderRegistry extends Context.Service<ProviderRegistry, Record<never, never>>()(
  "ade/provider/ProviderRegistry",
) {}

export const layer = Layer.succeed(ProviderRegistry, {});
