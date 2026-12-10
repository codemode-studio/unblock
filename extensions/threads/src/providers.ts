import { type ProviderSessionId, ProviderSetupError } from "@ade/orchestration-contracts";
import * as OrchestrationRuntime from "@ade/orchestration/host/OrchestrationRuntime";
import * as ProviderAdapter from "@ade/provider-core/server/ProviderAdapter";
import { ExtensionPoint } from "@ade/sdk";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Provider from "./Provider.ts";

type Adapter = ProviderAdapter.ProviderAdapterV2["Service"];
type Contribution = ExtensionPoint.Contribution<Provider.Descriptor, Provider.Implementation>;

const isDescriptor = Schema.is(Provider.Descriptor);

const endingSessionsWhenGone = (
  contribution: Contribution,
  adapter: Adapter,
  gone: Deferred.Deferred<void>,
): Adapter => {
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

export const keepInSync = Effect.gen(function* () {
  const host = yield* Effect.context<OrchestrationRuntime.AdapterHost>();
  const adapters = yield* OrchestrationRuntime.Adapters;
  const outer = yield* Effect.scope;
  const live = new Map<
    Contribution,
    { readonly gone: Deferred.Deferred<void>; readonly scope: Scope.Closeable }
  >();

  const start = (contribution: Contribution) =>
    Effect.gen(function* () {
      const { descriptor, implementation } = contribution;
      const scope = yield* Scope.fork(outer);
      const gone = yield* Deferred.make<void>();
      live.set(contribution, { gone, scope });
      const adapter = yield* implementation.adapter.pipe(
        Effect.provideContext(host),
        Scope.provide(scope),
      );
      if (adapter.instanceId !== descriptor.id || adapter.driver !== descriptor.driver) {
        return yield* Effect.fail(
          `its adapter's instanceId and driver are ${adapter.instanceId} and ${adapter.driver}, not the descriptor's`,
        );
      }
      yield* adapters
        .add(endingSessionsWhenGone(contribution, adapter, gone))
        .pipe(Scope.provide(scope));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Ignoring ${contribution.descriptor.name} from ${contribution.extensionId}: ${Cause.pretty(cause)}`,
        ),
      ),
    );

  const sync = (contributions: ReadonlyArray<Contribution>) =>
    Effect.gen(function* () {
      for (const [contribution, { gone, scope }] of live) {
        if (contributions.includes(contribution)) continue;
        live.delete(contribution);
        yield* Deferred.succeed(gone, undefined);
        yield* Scope.close(scope, Exit.void);
      }
      for (const contribution of contributions) {
        if (live.has(contribution)) continue;
        if (!isDescriptor(contribution.descriptor)) {
          yield* Effect.logWarning(
            `Ignoring an agent from ${contribution.extensionId}: its descriptor is invalid.`,
          );
          continue;
        }
        if (contribution.descriptor.available) yield* start(contribution);
      }
    });

  yield* sync(yield* ExtensionPoint.contributions(Provider.point));
  yield* ExtensionPoint.watch(Provider.point).pipe(Stream.runForEach(sync), Effect.forkScoped);
});
