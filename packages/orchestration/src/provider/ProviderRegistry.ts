// Stand-in for T3 Code's apps/server/src/provider/ProviderRegistry.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Provider status probing is not in this build; the registry has no methods yet.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class ProviderRegistry extends Context.Service<ProviderRegistry, Record<never, never>>()(
  "un/provider/ProviderRegistry",
) {}

export const layer = Layer.succeed(ProviderRegistry, {});
