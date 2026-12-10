// Stand-in for T3 Code's apps/server/src/resourceTelemetry/NativeTelemetryClient.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// The native resource monitor is not in this build: the service is never provided, so readers fall back to `ps`.

import type { ResourceMonitorProcessTableEntry } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class NativeTelemetryClient extends Context.Service<
  NativeTelemetryClient,
  {
    readonly processIdentities?: Effect.Effect<ReadonlyArray<ResourceMonitorProcessTableEntry>>;
  }
>()("ade/resourceTelemetry/NativeTelemetryClient") {}
