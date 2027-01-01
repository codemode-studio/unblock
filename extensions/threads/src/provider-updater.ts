import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
  type ServerProviderVersionAdvisory,
} from "@unblock/orchestration-contracts";
import * as KernelSettings from "@unblock/orchestration/serverSettings";
import * as ModelManifest from "@unblock/orchestration/provider/ModelManifest";
import * as ProviderAutoUpdate from "@unblock/orchestration/provider/ProviderAutoUpdate";
import * as ProviderInstallationGate from "@unblock/orchestration/provider/ProviderInstallationGate";
import * as ProviderMaintenanceRunner from "@unblock/orchestration/provider/providerMaintenanceRunner";
import * as ProviderRegistry from "@unblock/orchestration/provider/ProviderRegistry";
import * as ProviderLatestVersions from "@unblock/provider-core/server/ProviderLatestVersions";
import * as MaintenanceResolver from "@unblock/provider-core/server/maintenanceResolver";
import { Command } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcRef from "effect/RcRef";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as OfferedManifest from "./model-manifest.ts";
import type * as Provider from "./provider.ts";
import type { AgentUpdate } from "./provider-updates.ts";
import type { Agents } from "./providers.ts";
import * as SystemPackages from "./system-packages.ts";

const CHECK_INTERVAL = "1 hour";

type Resolve = Effect.Success<ReturnType<Provider.Maintenance["make"]>>;

interface Found {
  readonly advisory: ServerProviderVersionAdvisory;
  /** Names the installation an update replaces, when Unblock can replace it. */
  readonly installation: string | null;
  /** Whether the newest version is known not to work with this Unblock. */
  readonly refused: boolean;
  /** Whether the system's package manager installed it, which updates it in a terminal. */
  readonly isSystem: boolean;
}

const isActive = (state: ServerProviderUpdateState | undefined) =>
  state?.status === "queued" || state?.status === "running";

const asServerProvider = (descriptor: Provider.Descriptor, checkedAt: string): ServerProvider => ({
  instanceId: descriptor.id,
  driver: descriptor.driver,
  enabled: true,
  installed: descriptor.installed ?? descriptor.version !== undefined,
  version: descriptor.version ?? null,
  status: descriptor.available ? "ready" : "error",
  ...(descriptor.reason ? { message: descriptor.reason } : {}),
  auth: descriptor.auth ?? { status: "unknown" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
});

export const make = Effect.fnUntraced(function* (host: {
  readonly agents: Agents;
  readonly folder: string;
  readonly settings: Effect.Effect<{
    readonly enableProviderUpdateChecks: boolean;
    readonly autoUpdateProviders: boolean;
  }>;
}) {
  const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const services = yield* Layer.build(
    Layer.merge(ProviderLatestVersions.layer, FetchHttpClient.layer),
  );
  const resolverContext = Context.merge(
    yield* Effect.context<MaintenanceResolver.ProviderMaintenanceResolverServices>(),
    Context.pick(HttpClient.HttpClient)(services),
  );

  let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
  const checkedAt = new Map<ProviderInstanceId, string>();
  const found = new Map<ProviderInstanceId, Found>();
  const states = new Map<ProviderInstanceId, ServerProviderUpdateState>();
  const shown = yield* SubscriptionRef.make<ReadonlyArray<AgentUpdate>>([]);

  const system = yield* SystemPackages.make(host.folder);
  const resolvers = new WeakMap<Provider.Maintenance, Effect.Effect<Resolve>>();
  const resolverFor = Effect.fnUntraced(function* (maintenance: Provider.Maintenance) {
    const known = resolvers.get(maintenance);
    if (known) return yield* known;
    const made = yield* Effect.cached(
      maintenance
        .make({ npmCacheDir: NodePath.join(host.folder, "npm-versions") })
        .pipe(Effect.provideContext(resolverContext)),
    );
    resolvers.set(maintenance, made);
    return yield* made;
  });
  const capabilitiesOf = Effect.fnUntraced(function* (
    id: ProviderInstanceId,
    options?: { readonly fresh?: boolean },
  ) {
    const maintenance = yield* host.agents.maintenanceOf(id);
    if (maintenance === undefined) return undefined;
    const capabilities = yield* (yield* resolverFor(maintenance))(options);
    return system ? yield* system.claim(capabilities, options) : capabilities;
  });

  const installed = host.agents.list.pipe(
    Effect.map((list) => list.filter(({ checking, installed: is }) => !checking && is !== false)),
  );
  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const getProviders = Effect.gen(function* () {
    const at = yield* now;
    return (yield* installed).map((descriptor): ServerProvider => {
      if (!checkedAt.has(descriptor.id)) checkedAt.set(descriptor.id, at);
      const known = found.get(descriptor.id);
      const updateState = states.get(descriptor.id);
      const compatibility = known?.advisory.latestVersion
        ? ModelManifest.providerCompatibility(
            manifest,
            descriptor.driver,
            known.advisory.latestVersion,
          )
        : undefined;
      return {
        ...asServerProvider(descriptor, checkedAt.get(descriptor.id) ?? at),
        ...(known && { versionAdvisory: known.advisory }),
        ...(compatibility && {
          compatibilityAdvisory: { ...compatibility, latestVersionStatus: compatibility.status },
        }),
        ...(updateState && { updateState }),
      };
    });
  });

  const publish = Effect.gen(function* () {
    const first = new Map<string, ProviderInstanceId>();
    const list = (yield* installed).flatMap((descriptor): ReadonlyArray<AgentUpdate> => {
      const known = found.get(descriptor.id);
      const update = states.get(descriptor.id);
      if (!known) return [];
      const { advisory, installation, isSystem, refused } = known;
      const behind = advisory.status === "behind_latest" && !refused;
      const sameProgramAs = installation === null ? undefined : first.get(installation);
      if (installation !== null && !sameProgramAs) first.set(installation, descriptor.id);
      const canUpdate = behind && installation !== null;
      const message =
        isSystem && system
          ? `Run ${system.command} in a terminal to get version ${advisory.latestVersion}.`
          : advisory.message;
      return [
        {
          id: descriptor.id,
          name: descriptor.name,
          ...(descriptor.version && { version: descriptor.version }),
          ...(behind && advisory.latestVersion && { latest: advisory.latestVersion }),
          canUpdate,
          ...(behind && advisory.updateCommand && { command: advisory.updateCommand }),
          ...(behind && !canUpdate && message && { message }),
          ...(behind &&
            isSystem &&
            system && { system: { name: system.name, canOpen: system.canOpen() } }),
          ...(advisory.checkFailed && !behind && { checkFailed: true }),
          ...(sameProgramAs && { sameProgramAs }),
          ...(update && { update }),
        },
      ];
    });
    yield* SubscriptionRef.set(shown, list);
  });

  const look = Effect.fnUntraced(function* (provider: ServerProvider, fresh: boolean) {
    const capabilities = yield* capabilitiesOf(provider.instanceId, { fresh });
    if (capabilities === undefined) {
      found.delete(provider.instanceId);
      return;
    }
    const { enableProviderUpdateChecks } = yield* host.settings;
    if (fresh) yield* MaintenanceResolver.invalidateLatestProviderVersion(capabilities);
    const { versionAdvisory } =
      yield* MaintenanceResolver.enrichProviderSnapshotWithVersionAdvisory(provider, capabilities, {
        enableProviderUpdateChecks,
      });
    const compatibility = ModelManifest.providerCompatibility(
      manifest,
      provider.driver,
      versionAdvisory.latestVersion,
    );
    found.set(provider.instanceId, {
      advisory: versionAdvisory,
      installation: ProviderMaintenanceRunner.installationTargetKey(provider.driver, capabilities),
      refused: compatibility?.status === "broken" || compatibility?.status === "unsupported",
      isSystem: system?.manages(capabilities) ?? false,
    });
    const last = states.get(provider.instanceId)?.status;
    const outdated =
      versionAdvisory.status === "current"
        ? last === "failed" || last === "unchanged"
        : versionAdvisory.status === "behind_latest" && last === "succeeded";
    if (outdated) states.delete(provider.instanceId);
  });

  const checkAgain = Effect.fnUntraced(function* (ids: ReadonlyArray<ProviderInstanceId>) {
    const maintenances = yield* Effect.forEach(ids, host.agents.maintenanceOf);
    const looks = new Set(maintenances.flatMap((each) => each?.checkAgain ?? []));
    yield* Effect.forEach(looks, (run) => run, { concurrency: "unbounded", discard: true });
    const at = yield* now;
    for (const id of ids) checkedAt.set(id, at);
  });

  const checking = yield* Semaphore.make(1);
  const check = Effect.fnUntraced(
    function* ({ fresh }: { readonly fresh: boolean }) {
      if (fresh) yield* Effect.ignore(checkAgain((yield* installed).map(({ id }) => id)));
      const providers = yield* getProviders;
      for (const id of found.keys()) {
        if (!providers.some(({ instanceId }) => instanceId === id)) found.delete(id);
      }
      yield* Effect.forEach(
        providers,
        (provider) =>
          look(provider, fresh).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(`Couldn't check ${provider.instanceId} for updates.`, cause),
            ),
            Effect.andThen(publish),
          ),
        { concurrency: "unbounded", discard: true },
      );
    },
    Effect.provideContext(services),
    Semaphore.withPermit(checking),
  );

  const registry = ProviderRegistry.ProviderRegistry.of({
    getProviders,
    rescanWorkspace: () => Effect.void,
    streamChanges: Stream.empty,
    refresh: () => Effect.andThen(check({ fresh: false }), getProviders),
    refreshInstance: (id) => Effect.andThen(Effect.ignore(checkAgain([id])), getProviders),
    prepareUpdate: () => Effect.void,
    refreshAfterUpdate: (_driver, id) =>
      checkAgain([id]).pipe(
        Effect.andThen(getProviders),
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning(`Couldn't check ${id} after its update.`, cause), []),
        ),
      ),
    getProviderMaintenanceCapabilitiesForInstance: (id, driver, options) =>
      Effect.map(
        capabilitiesOf(id, options),
        (capabilities) =>
          capabilities ??
          MaintenanceResolver.makeManualOnlyProviderMaintenanceCapabilities({
            provider: driver,
            packageName: null,
          }),
      ),
    setProviderMaintenanceActionState: ({ instanceIds, state }) =>
      Effect.sync(() => {
        for (const id of instanceIds) {
          if (state === null) states.delete(id);
          else states.set(id, state);
        }
      }).pipe(Effect.andThen(publish), Effect.andThen(getProviders)),
  });

  const current = Effect.sync(() => manifest);
  const updating = yield* Layer.build(
    ProviderAutoUpdate.layer.pipe(
      Layer.provideMerge(ProviderMaintenanceRunner.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeedContext(services),
          Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
          Layer.succeed(KernelSettings.ServerSettingsService, {
            getSettings: Effect.map(host.settings, (chosen) => ({
              ...DEFAULT_SERVER_SETTINGS,
              ...chosen,
            })),
            updateSettings: KernelSettings.refuseUpdate,
            streamChanges: Stream.empty,
            subscribeChanges: Effect.succeed(Stream.empty),
          }),
          Layer.succeed(ModelManifest.ModelManifest, {
            current,
            refresh: current,
            forceRefresh: current,
            refreshOnDemand: current,
            refreshInBackground: Effect.void,
          }),
        ),
      ),
    ),
  );
  const runner = Context.get(updating, ProviderMaintenanceRunner.ProviderMaintenanceRunner);

  yield* gate.setInstallationResolver((id) =>
    Effect.map(capabilitiesOf(id), (capabilities) =>
      capabilities === undefined
        ? null
        : ProviderInstallationGate.launchedInstallation(capabilities),
    ),
  );
  yield* Effect.addFinalizer(() => gate.setInstallationResolver(() => Effect.succeed(null)));

  yield* OfferedManifest.changes.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        manifest = next;
      }),
    ),
    Effect.forkScoped,
  );

  const watching = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      yield* host.agents.changes.pipe(
        Stream.map((list) =>
          JSON.stringify(list.map(({ id, version, checking: is }) => [id, version, is])),
        ),
        Stream.changes,
        Stream.runForEach(() => check({ fresh: false })),
        Effect.forkScoped,
      );
      yield* (system?.changes ?? Stream.empty).pipe(
        Stream.runForEach(() => {
          const managed = [...found].flatMap(([id, { isSystem }]) => (isSystem ? [id] : []));
          return Effect.andThen(Effect.ignore(checkAgain(managed)), check({ fresh: false }));
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't follow the system's packages.", cause),
        ),
        Effect.forkScoped,
      );
      yield* Stream.tick(CHECK_INTERVAL).pipe(
        Stream.drop(1),
        Stream.runForEach(() =>
          Effect.gen(function* () {
            const behind = (yield* SubscriptionRef.get(shown)).filter(({ latest }) => latest);
            yield* Effect.ignore(checkAgain(behind.map(({ id }) => id)));
            yield* check({ fresh: false });
          }),
        ),
        Effect.forkScoped,
      );
    }),
    idleTimeToLive: "1 minute",
  });

  const update = Effect.fnUntraced(function* (only?: ReadonlyArray<ProviderInstanceId>) {
    yield* check({ fresh: false });
    const list = yield* SubscriptionRef.get(shown);
    const chosen = only
      ? yield* Effect.forEach(new Set(only), (id) => {
          const agent = list.find((each) => each.id === id);
          return agent && (agent.canUpdate || isActive(agent.update))
            ? Effect.succeed(agent)
            : Effect.fail(
                new Command.Failure({
                  reason: !agent
                    ? `No installed agent with the id ${id} can be checked for updates.`
                    : (agent.message ??
                      (agent.checkFailed
                        ? `Unblock couldn't look up the newest version of ${agent.name}. Check the connection and try again.`
                        : `${agent.name} is up to date.`)),
                }),
              );
        })
      : list.filter((agent) => agent.canUpdate && !agent.sameProgramAs && !isActive(agent.update));
    const providers = yield* getProviders;
    const outcomes = yield* Effect.forEach(
      chosen,
      (agent) =>
        Effect.gen(function* () {
          const provider = providers.find(({ instanceId }) => instanceId === agent.id);
          if (!provider) return;
          yield* runner
            .updateProvider({ provider: provider.driver, instanceId: agent.id })
            .pipe(Effect.mapError(({ reason }) => `${agent.name}: ${reason}`));
          const state = states.get(agent.id);
          if (state?.status === "succeeded") return;
          return yield* Effect.fail(`${agent.name}: ${state?.message ?? "the update failed."}`);
        }).pipe(
          Effect.as(undefined),
          Effect.catch((reason) => Effect.succeed(reason)),
        ),
      { concurrency: "unbounded" },
    );
    yield* check({ fresh: false });
    const failures = outcomes.filter((reason) => reason !== undefined);
    if (failures.length > 0) return yield* new Command.Failure({ reason: failures.join("\n") });
    return yield* SubscriptionRef.get(shown);
  });

  const openSystemUpdate = Effect.gen(function* () {
    if (!system) {
      return yield* new Command.Failure({
        reason: "Unblock knows no package manager on this machine that updates agents.",
      });
    }
    if (!system.canOpen()) {
      return yield* new Command.Failure({
        reason: `This machine has no screen to open a terminal on. Run ${system.command} there.`,
      });
    }
    yield* system.open.pipe(Effect.mapError((reason) => new Command.Failure({ reason })));
    return { command: system.command };
  });

  return {
    check,
    update,
    openSystemUpdate,
    list: SubscriptionRef.get(shown),
    changes: Stream.unwrap(Effect.as(RcRef.get(watching), SubscriptionRef.changes(shown))),
  };
});
