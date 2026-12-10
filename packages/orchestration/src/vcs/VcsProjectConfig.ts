// Stand-in for T3 Code's apps/server/src/vcs/VcsProjectConfig.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Project VCS configuration is not read in this build; the service has no methods yet.

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class VcsProjectConfig extends Context.Service<VcsProjectConfig, Record<never, never>>()(
  "ade/vcs/VcsProjectConfig",
) {}

export const layer = Layer.succeed(VcsProjectConfig, {});
