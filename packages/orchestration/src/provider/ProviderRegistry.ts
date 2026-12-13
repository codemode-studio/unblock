// Stand-in for T3 Code's apps/server/src/provider/ProviderRegistry.ts at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
// Provider status probing is not in this build; the registry has no methods yet.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class ProviderRegistry extends Context.Service<ProviderRegistry, Record<never, never>>()(
  "un/provider/ProviderRegistry",
) {}

export const layer = Layer.succeed(ProviderRegistry, {});
