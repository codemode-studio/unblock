// Stand-in for T3 Code's apps/server/src/provider/ProviderRegistry.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// The threads extension lists agents and their skills itself, so no host provides this service.

import type { ServerProvider } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly rescanWorkspace: (cwd: string) => Effect.Effect<void>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
  }
>()("un/provider/ProviderRegistry") {}
