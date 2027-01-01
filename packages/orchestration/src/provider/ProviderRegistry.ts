// Stand-in for T3 Code's apps/server/src/provider/ProviderRegistry.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// The threads extension lists agents and their skills itself, and provides this service only to what updates them.

import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUpdateState,
} from "@unblock/orchestration-contracts";
import type { ProviderMaintenanceCapabilities } from "@unblock/provider-core/server/maintenanceResolver";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

type Listed = Effect.Effect<ReadonlyArray<ServerProvider>>;

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Listed;
    readonly rescanWorkspace: (cwd: string) => Effect.Effect<void>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
    readonly refresh: () => Listed;
    readonly refreshInstance: (instanceId: ProviderInstanceId) => Listed;
    /** Ends what is kept idle on these agents' program, so nothing holds the files being replaced. */
    readonly prepareUpdate: (instanceIds: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<void>;
    /** Looks at every agent of this kind again, and lists those it could look at. */
    readonly refreshAfterUpdate: (
      provider: ProviderDriverKind,
      instanceId: ProviderInstanceId,
    ) => Listed;
    readonly getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProviderMaintenanceCapabilities>;
    readonly setProviderMaintenanceActionState: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: "update";
      readonly state: ServerProviderUpdateState | null;
      readonly targetVersion?: string | undefined;
    }) => Listed;
  }
>()("un/provider/ProviderRegistry") {}
