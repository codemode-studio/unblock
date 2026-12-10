// Stand-in for T3 Code's apps/server/src/resourceTelemetry/NativeTelemetryClient.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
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
