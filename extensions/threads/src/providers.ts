import { type ProviderSessionId, ProviderSetupError } from "@ade/orchestration-contracts";
import * as ProviderAdapter from "@ade/provider-core/server/ProviderAdapter";
import { ExtensionPoint } from "@ade/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Provider from "./Provider.ts";

type Adapter = ProviderAdapter.ProviderAdapterV2["Service"];
type Contribution = ExtensionPoint.Contribution<Provider.Descriptor, Provider.Implementation>;

const isDescriptor = Schema.is(Provider.Descriptor);

const endingSessionsWhenGone = (
  contribution: Contribution,
  gone: Deferred.Deferred<void>,
): Adapter => {
  const { adapter } = contribution.implementation;
  const failWhenGone = (providerSessionId: ProviderSessionId) =>
    Stream.interruptWhen(
      Deferred.await(gone).pipe(
        Effect.andThen(
          Effect.fail(
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver: adapter.driver,
              providerSessionId,
              cause: new ProviderSetupError({
                instanceId: adapter.instanceId,
                operation: "session",
                detail: `${contribution.descriptor.name} stopped: the extension ${contribution.extensionId} that provides it was turned off or removed. Turn it on again, or send the message to another agent.`,
              }),
            }),
          ),
        ),
      ),
    );
  return {
    ...adapter,
    openSession: (input) =>
      Effect.map(adapter.openSession(input), (session) => ({
        ...session,
        events: session.events.pipe(failWhenGone(session.providerSessionId)),
        ...(session.subscribeEvents === undefined
          ? {}
          : {
              subscribeEvents: Effect.map(session.subscribeEvents, (subscription) => ({
                ...subscription,
                events: subscription.events.pipe(failWhenGone(session.providerSessionId)),
              })),
            }),
      })),
  };
};

export const keepInSync = Effect.fnUntraced(function* (adapters: Array<Adapter>) {
  const live = new Map<
    Contribution,
    { readonly gone: Deferred.Deferred<void>; adapter: Adapter }
  >();

  const sync = (contributions: ReadonlyArray<Contribution>) =>
    Effect.gen(function* () {
      for (const [contribution, { gone }] of live) {
        if (contributions.includes(contribution)) continue;
        live.delete(contribution);
        yield* Deferred.succeed(gone, undefined);
      }
      for (const contribution of contributions) {
        if (live.has(contribution)) continue;
        const { descriptor, implementation } = contribution;
        if (
          !isDescriptor(descriptor) ||
          implementation.adapter.instanceId !== descriptor.id ||
          implementation.adapter.driver !== descriptor.driver
        ) {
          yield* Effect.logWarning(
            `Ignoring an agent from ${contribution.extensionId}: its descriptor is invalid or does not match its adapter's instanceId and driver.`,
          );
          continue;
        }
        const gone = yield* Deferred.make<void>();
        live.set(contribution, { gone, adapter: endingSessionsWhenGone(contribution, gone) });
      }
      adapters.splice(
        0,
        adapters.length,
        ...[...live].flatMap(([contribution, { adapter }]) =>
          contribution.descriptor.available ? [adapter] : [],
        ),
      );
    });

  yield* sync(yield* ExtensionPoint.contributions(Provider.point));
  yield* ExtensionPoint.watch(Provider.point).pipe(Stream.runForEach(sync), Effect.forkScoped);
});
