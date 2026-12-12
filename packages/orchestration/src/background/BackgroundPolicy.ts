// Stand-in for T3 Code's apps/server/src/background/BackgroundPolicy.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// No client reports its activity and no host power is read in this build: background work always runs.

import type {
  AuthSessionId,
  BackgroundPolicySnapshot,
  BackgroundScope,
  ClientActivityReportInput,
  RpcClientId,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class BackgroundPolicy extends Context.Service<
  BackgroundPolicy,
  {
    readonly reportClientActivity: (
      sessionId: AuthSessionId,
      rpcClientId: RpcClientId,
      input: ClientActivityReportInput,
    ) => Effect.Effect<void>;
    readonly removeRpcClient: (
      sessionId: AuthSessionId,
      rpcClientId: RpcClientId,
    ) => Effect.Effect<void>;
    readonly snapshot: Effect.Effect<BackgroundPolicySnapshot>;
    readonly shouldRunScopeWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    readonly shouldRunOpportunisticWork: Effect.Effect<boolean>;
    readonly shouldRunHostWork: Effect.Effect<boolean>;
  }
>()("un/background/BackgroundPolicy") {}

export const layer = Layer.succeed(BackgroundPolicy, {
  reportClientActivity: () => Effect.void,
  removeRpcClient: () => Effect.void,
  snapshot: Effect.map(DateTime.now, (now) => ({
    hostPower: {
      source: "unknown" as const,
      idle: "unknown" as const,
      idleSeconds: null,
      locked: "unknown" as const,
      suspended: false,
      onBattery: "unknown" as const,
      lowPowerMode: "unknown" as const,
      thermalState: "unknown" as const,
      stale: true,
      updatedAt: now,
    },
    leases: [],
    activeForegroundLeaseCount: 0,
    activeScopeKeys: [],
    shouldRunOpportunisticWork: true,
    updatedAt: now,
  })),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
  shouldRunHostWork: Effect.succeed(true),
});
