// Stand-in for T3 Code's apps/server/src/resourceTelemetry/NativeTelemetryClient.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// The native resource monitor is not in this build: the service is never provided, so readers fall back to `ps`.

import type { ResourceMonitorProcessTableEntry } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class NativeTelemetryClient extends Context.Service<
  NativeTelemetryClient,
  {
    readonly processIdentities?: Effect.Effect<ReadonlyArray<ResourceMonitorProcessTableEntry>>;
  }
>()("un/resourceTelemetry/NativeTelemetryClient") {}
