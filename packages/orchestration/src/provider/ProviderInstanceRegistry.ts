// Stand-in for T3 Code's apps/server/src/provider/ProviderInstanceRegistry.ts at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
// The provider instances the host hands in, looked up by id: the seam for Unblock's provider extension point.

import type { ProviderInstanceId, ServerProvider } from "@unblock/orchestration-contracts";
import type { ProviderInstance } from "@unblock/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export class ProviderInstanceRegistry extends Context.Service<
  ProviderInstanceRegistry,
  {
    readonly getInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstance | undefined>;
    readonly listInstances: Effect.Effect<ReadonlyArray<ProviderInstance>>;
    readonly listUnavailable: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly streamChanges: Stream.Stream<void>;
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  }
>()("un/provider/ProviderInstanceRegistry") {}

export const layer = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry,
    Effect.map(PubSub.unbounded<void>(), (changes) => ({
      getInstance: (instanceId: ProviderInstanceId) =>
        Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    })),
  );

export const layerEmpty = layer([]);
