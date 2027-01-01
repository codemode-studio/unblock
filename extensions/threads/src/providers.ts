import {
  type ProviderInstanceId,
  type ProviderSessionId,
  ProviderSetupError,
} from "@unblock/orchestration-contracts";
import * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import { ExtensionPoint, Registry } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Provider from "./provider.ts";

type Adapter = ProviderAdapter.ProviderAdapter["Service"];
type Contribution = ExtensionPoint.Contribution<Provider.Descriptor, Provider.Implementation>;

type Auth = NonNullable<Provider.Implementation["auth"]>;
const isSetupError = Schema.is(ProviderSetupError);
const isDescriptor = Schema.is(Provider.Descriptor);
const BUILD_TIMEOUT = "30 seconds";
/** Longer than any agent takes to find out whether it can run. */
const CHECK_TIMEOUT = "30 seconds";

const endingSessionsWhenGone = (
  contribution: Contribution,
  adapter: Adapter,
  gone: Deferred.Deferred<void>,
  checkPeers: (
    id: ProviderInstanceId,
    auth: Auth,
  ) => Effect.Effect<ReadonlyArray<Auth>, ProviderSetupError>,
): Adapter => {
  const { auth } = contribution.implementation;
  const open: Adapter["openSession"] = (input) => {
    if (!auth) return adapter.openSession(input);
    const start = checkPeers(adapter.instanceId, auth).pipe(
      Effect.andThen(() => adapter.openSession(input)),
    );
    return (auth.withAccess?.(start) ?? start).pipe(
      Effect.mapError((cause) =>
        isSetupError(cause)
          ? new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: adapter.driver,
              providerSessionId: input.providerSessionId,
              cause,
            })
          : cause,
      ),
    );
  };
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
      Effect.map(open(input), (session) => {
        const { subscribeEvents } = session;
        return {
          ...session,
          events: session.events.pipe(failWhenGone(session.providerSessionId)),
          ...(subscribeEvents === undefined
            ? {}
            : {
                subscribeEvents: (accept) =>
                  Effect.map(subscribeEvents(accept), (subscription) => ({
                    ...subscription,
                    events: subscription.events.pipe(failWhenGone(session.providerSessionId)),
                  })),
              }),
        };
      }),
  };
};

/**
 * The extension that first offered an agent id owns it until it withdraws it.
 * Its later contributions replace the offer for new sessions; the adapters of
 * earlier ones stay open for the sessions they run, until the id is withdrawn.
 */
interface Owner {
  readonly extensionId: string;
  readonly gone: Deferred.Deferred<void>;
  readonly lifetime: Scope.Closeable;
  contribution: Contribution;
  shown: Provider.Descriptor;
  offered: Scope.Closeable | undefined;
}

/** The agents as they are: what is offered to threads, and why anything else is not. */
export const make = Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  const shownRef = yield* SubscriptionRef.make<ReadonlyArray<Provider.Descriptor>>([]);
  let listed: ReadonlyArray<Provider.Descriptor> = [];
  let usage = new Map<string, NonNullable<Provider.Implementation["usageLimits"]>>();
  let usageChanges: ReadonlyArray<NonNullable<Provider.Implementation["usageChanges"]>> = [];
  let authControllers = new Map<string, Auth>();
  let implementations = new Map<string, Provider.Implementation>();
  const checkPeers = (instanceId: ProviderInstanceId, auth: Auth) =>
    Effect.gen(function* () {
      const binding = auth.credentialBinding;
      const peers: Array<Auth> = [];
      if (!binding) return peers;
      for (const peer of authControllers.values()) {
        if (
          peer === auth ||
          peer.credentialBinding?.key !== binding.key ||
          peer.credentialBinding.owner !== binding.owner
        )
          continue;
        if (peer.isChangingCredentials && (yield* peer.isChangingCredentials))
          return yield* new ProviderSetupError({
            instanceId,
            operation: "session",
            detail: "Provider sign-in is changing. Try again after it finishes.",
          });
        peers.push(peer);
      }
      return peers;
    });
  let catchUp: Effect.Effect<void> = Effect.void;
  const withUsage = (descriptor: Provider.Descriptor) => {
    const read = usage.get(descriptor.id);
    return read === undefined
      ? Effect.succeed(descriptor)
      : Effect.map(read, (usageLimits) =>
          usageLimits === undefined ? descriptor : { ...descriptor, usageLimits },
        );
  };
  const stopPeerSessions = (id: ProviderInstanceId, auth: Auth) =>
    checkPeers(id, auth).pipe(
      Effect.flatMap((peers) =>
        Effect.forEach(peers, (peer) => peer.invalidate ?? Effect.void, { discard: true }),
      ),
    );
  return {
    /** Catches up with the point first, so a contribution made just before is listed as it is. */
    list: Effect.suspend(() => catchUp).pipe(
      Effect.andThen(Effect.suspend(() => Effect.forEach(listed, withUsage))),
    ),
    /** Waits while the agent with this id is still finding out whether it can run. */
    checked: (id: string) =>
      Effect.suspend(() => catchUp).pipe(
        Effect.andThen(
          SubscriptionRef.changes(shownRef).pipe(
            Stream.filter((shown) => !shown.some((agent) => agent.id === id && agent.checking)),
            Stream.runHead,
            Effect.timeoutOption(CHECK_TIMEOUT),
          ),
        ),
        Effect.asVoid,
      ),
    /** The agents now, then again each time one is offered, changes or is withdrawn. */
    changes: Stream.unwrap(
      Effect.as(
        Effect.suspend(() => catchUp),
        SubscriptionRef.changes(shownRef),
      ),
    ).pipe(
      Stream.switchMap((shown) => {
        const snapshots = Effect.forEach(shown, withUsage);
        return usageChanges.length === 0
          ? Stream.fromEffect(snapshots)
          : Stream.zipLatestAll(...usageChanges).pipe(Stream.mapEffect(() => snapshots));
      }),
    ),
    stopPeerSessions,
    signsInFromTerminal: (id: string) =>
      Effect.suspend(() => catchUp).pipe(
        Effect.andThen(Effect.sync(() => implementations.get(id)?.terminalSignIn !== undefined)),
      ),
    /** An agent's own sign-in program. Stops the sessions on the account it replaces. */
    signIn: Effect.fnUntraced(function* (id: string, methodId: string | undefined) {
      yield* catchUp;
      const agent = listed.find((descriptor) => descriptor.id === id);
      const signIn = implementations.get(id)?.terminalSignIn;
      if (!agent || !signIn)
        return yield* Effect.fail(`${agent?.name ?? id} does not sign in from a terminal.`);
      const program = yield* signIn(methodId);
      const auth = authControllers.get(id);
      if (auth) {
        yield* stopPeerSessions(agent.id, auth).pipe(Effect.mapError((error) => error.detail));
        yield* auth.invalidate ?? Effect.void;
      }
      return program;
    }),
    authFor: (id: string) =>
      Effect.suspend(() => catchUp).pipe(
        Effect.andThen(Effect.sync(() => authControllers.get(id))),
      ),
    offeredBy: (id: string) =>
      Effect.suspend(() => catchUp).pipe(
        Effect.andThen(Effect.sync(() => implementations.get(id)?.offered)),
      ),
    maintenanceOf: (id: string) =>
      Effect.suspend(() => catchUp).pipe(
        Effect.andThen(Effect.sync(() => implementations.get(id)?.maintenance)),
      ),
    contextBy: (id: string) =>
      Effect.suspend(() => catchUp).pipe(
        Effect.andThen(Effect.sync(() => implementations.get(id)?.context)),
      ),
    authChanges: (id: string) =>
      Stream.unwrap(
        Effect.as(
          Effect.suspend(() => catchUp),
          SubscriptionRef.changes(shownRef),
        ),
      ).pipe(
        Stream.map(() => authControllers.get(id)),
        Stream.changes,
      ),
    /** Why no agent with this id can start a session, as the agent's extension put it. */
    reasonFor: (id: string) => {
      const withId = listed.filter((descriptor) => descriptor.id === id);
      const first = withId[0];
      return first?.reason === undefined || withId.some((descriptor) => descriptor.available)
        ? undefined
        : `${first.name} is not available: ${first.reason}`;
    },
    keepInSync: Effect.gen(function* () {
      const host = yield* Effect.context<OrchestrationRuntime.AdapterHost>();
      const adapters = yield* OrchestrationRuntime.Adapters;
      const outer = yield* Effect.scope;
      const owners = new Map<string, Owner>();

      const offer = (owner: Owner) =>
        Effect.gen(function* () {
          const { descriptor, implementation, extensionId } = owner.contribution;
          if (owner.offered !== undefined) yield* Scope.close(owner.offered, Exit.void);
          owner.offered = undefined;
          owner.shown = descriptor;
          if (!descriptor.available) return;
          const scope = yield* Scope.fork(owner.lifetime);
          const built = yield* Effect.exit(
            implementation.adapter.pipe(
              Effect.provideContext(host),
              Scope.provide(scope),
              Effect.timeoutOption(BUILD_TIMEOUT),
            ),
          );
          const adapter =
            Exit.isSuccess(built) && built.value._tag === "Some" ? built.value.value : undefined;
          const problem = Exit.isFailure(built)
            ? Cause.pretty(built.cause)
            : adapter === undefined
              ? `its adapter did not finish building within ${BUILD_TIMEOUT}`
              : adapter.instanceId !== descriptor.id || adapter.driver !== descriptor.driver
                ? `its adapter's instanceId and driver are ${adapter.instanceId} and ${adapter.driver}, not the descriptor's`
                : undefined;
          if (adapter === undefined || problem !== undefined) {
            yield* Scope.close(scope, Exit.void);
            const reason = `${extensionId} could not start ${descriptor.name}: ${problem}.`;
            yield* Effect.logWarning(reason);
            owner.shown = { ...descriptor, available: false, reason };
            return;
          }
          const writer =
            descriptor.textGeneration === true && implementation.textGeneration !== undefined
              ? yield* Effect.exit(
                  implementation.textGeneration.pipe(
                    Effect.provideContext(host),
                    Scope.provide(scope),
                    Effect.timeout(BUILD_TIMEOUT),
                  ),
                )
              : undefined;
          if (writer !== undefined && Exit.isFailure(writer)) {
            yield* Effect.logWarning(
              `${extensionId} could not start ${descriptor.name}'s text generation, so other agents write its threads' titles: ${Cause.pretty(writer.cause)}`,
            );
          }
          const textGeneration =
            writer !== undefined && Exit.isSuccess(writer) ? writer.value : undefined;
          const offered = yield* Scope.fork(scope);
          yield* adapters
            .add(endingSessionsWhenGone(owner.contribution, adapter, owner.gone, checkPeers), {
              supportedRuntimeModes: descriptor.supportedRuntimeModes,
              textGeneration,
            })
            .pipe(Scope.provide(offered));
          owner.offered = offered;
        });

      const sync = (contributions: ReadonlyArray<Contribution>) =>
        Effect.gen(function* () {
          const valid: Array<Contribution> = [];
          for (const contribution of contributions) {
            if (isDescriptor(contribution.descriptor)) valid.push(contribution);
            else
              yield* Effect.logWarning(
                `Ignoring an agent from ${contribution.extensionId}: its descriptor is invalid.`,
              );
          }
          for (const [id, owner] of owners) {
            const kept = valid.some(
              ({ extensionId, descriptor }) =>
                extensionId === owner.extensionId && descriptor.id === id,
            );
            if (kept) continue;
            owners.delete(id);
            yield* Deferred.succeed(owner.gone, undefined);
            yield* Scope.close(owner.lifetime, Exit.void);
          }

          const shown: Array<Provider.Descriptor> = [];
          for (const contribution of valid) {
            const { descriptor, extensionId } = contribution;
            const owner = owners.get(descriptor.id);
            if (owner === undefined) {
              const created: Owner = {
                extensionId,
                gone: yield* Deferred.make<void>(),
                lifetime: yield* Scope.fork(outer),
                contribution,
                shown: descriptor,
                offered: undefined,
              };
              owners.set(descriptor.id, created);
              yield* offer(created);
              shown.push(created.shown);
            } else if (owner.contribution === contribution) {
              shown.push(owner.shown);
            } else if (owner.extensionId === extensionId && !valid.includes(owner.contribution)) {
              owner.contribution = contribution;
              yield* offer(owner);
              shown.push(owner.shown);
            } else {
              const reason = `${extensionId} offers an agent with the id ${descriptor.id}, which ${owner.extensionId} already offers, so it is not used.`;
              yield* Effect.logWarning(reason);
              shown.push({ ...descriptor, available: false, reason });
            }
          }
          listed = shown;
          usage = new Map(
            [...owners].flatMap(([id, owner]) => {
              const read = owner.contribution.implementation.usageLimits;
              return read === undefined ? [] : [[id, read] as const];
            }),
          );
          usageChanges = [...owners.values()].flatMap(
            ({ contribution }) => contribution.implementation.usageChanges ?? [],
          );
          authControllers = new Map(
            [...owners].flatMap(([id, owner]) => {
              const controller = owner.contribution.implementation.auth;
              return controller === undefined ? [] : [[id, controller] as const];
            }),
          );
          implementations = new Map(
            [...owners].map(([id, owner]) => [id, owner.contribution.implementation]),
          );
          yield* SubscriptionRef.set(shownRef, shown);
        });

      const registry = yield* Registry;
      catchUp = ExtensionPoint.contributions(Provider.point).pipe(
        Effect.flatMap(sync),
        Semaphore.withPermit(lock),
        Effect.provideService(Registry, registry),
      );
      yield* catchUp;
      yield* ExtensionPoint.watch(Provider.point).pipe(
        Stream.runForEach((contributions) => Semaphore.withPermit(lock)(sync(contributions))),
        Effect.forkScoped,
      );
    }),
  };
});

export type Agents = Effect.Success<typeof make>;
