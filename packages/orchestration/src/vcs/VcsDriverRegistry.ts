// Stand-in for T3 Code's apps/server/src/vcs/VcsDriverRegistry.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No version control driver is in this build; the registry has no methods yet.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class VcsDriverRegistry extends Context.Service<VcsDriverRegistry, Record<never, never>>()(
  "ade/vcs/VcsDriverRegistry",
) {}

export const layer = Layer.succeed(VcsDriverRegistry, {});
