import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import type * as Provider from "@unblock/extension-threads/provider";
import { ProviderInstanceId, type ServerProvider } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { resolveSelfInvocation } from "@unblock/orchestration-shared/nodeRuntime";
import * as ProviderHostFromConfig from "@unblock/orchestration/host/provider-host-from-config";
import { makeAcpNativeLoggerFactory } from "@unblock/provider-acp/server/nativeLogging";
import {
  ACP_REGISTRY_PROVIDER,
  acpRegistryCapabilities,
  makeAcpRegistryAdapter,
} from "@unblock/provider-acp-registry/server/adapter";
import * as AcpRegistrySupport from "@unblock/provider-acp-registry/server/AcpRegistrySupport";
import { buildCheckedAcpRegistrySnapshot } from "@unblock/provider-acp-registry/server/driver";
import { probeAcpRegistryConfiguration } from "@unblock/provider-acp-registry/server/probe";
import { AcpRegistrySettings } from "@unblock/provider-acp-registry/settings";
import { makeFxAdapter } from "@unblock/provider-fx/server/adapter";
import { FX_DRIVER_KIND, FxProviderCapabilities } from "@unblock/provider-fx/server/constants";
import { checkFxProviderStatus, readFxDefaultChoice } from "@unblock/provider-fx/server/status";
import { FxSettings } from "@unblock/provider-fx/settings";
import { KIRO_PROVIDER, makeKiroAdapter } from "@unblock/provider-kiro/server/adapter";
import { KiroProviderCapabilities } from "@unblock/provider-kiro/server/constants";
import { checkKiroProviderStatus, kiroDefaultModelId } from "@unblock/provider-kiro/server/status";
import { KiroSettings } from "@unblock/provider-kiro/settings";
import * as ProviderHost from "@unblock/provider-core/server/ProviderHost";
import * as ProviderEventLoggers from "@unblock/provider-core/server/ProviderEventLoggers";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import { providerProbeEnvironment } from "@unblock/provider-core/server/snapshotProbe";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import { ChildProcessSpawner } from "effect/process";

import type { Agent, Chosen } from "./agents.ts";

export const instanceIdOf = (agent: Agent) => ProviderInstanceId.make(agent.id);

const settingsFor = (agent: Agent): AcpRegistrySettings =>
  Schema.decodeSync(AcpRegistrySettings)({
    source: "local",
    commandPath: agent.program,
    commandArgs: agent.arguments,
  });

const kiroSettingsFor = (agent: Agent) =>
  Schema.decodeSync(KiroSettings)({ enabled: true, binaryPath: agent.program });

const fxSettingsFor = (agent: Agent) =>
  Schema.decodeSync(FxSettings)({ enabled: true, binaryPath: agent.program });

/** The driver an agent runs with, its own when upstream gives it one, and what its adapter declares. */
const driverOf = (agent: Agent) => {
  switch (agent.driver) {
    case "kiro":
      return { driver: KIRO_PROVIDER, capabilities: KiroProviderCapabilities };
    case "fx":
      return { driver: FX_DRIVER_KIND, capabilities: FxProviderCapabilities };
    default:
      return {
        driver: ACP_REGISTRY_PROVIDER,
        capabilities: acpRegistryCapabilities(settingsFor(agent)),
      };
  }
};

const noRegistry = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        description:
          "Unblock runs ACP agents from their own programs and never fetches the ACP registry.",
      }),
    }),
  ),
);

const catalogOver = <E, R>(host: Layer.Layer<ProviderHost.ProviderHost, E, R>) =>
  Layer.provideMerge(AcpRegistrySupport.layerFromHost, [
    Layer.succeed(HttpClient.HttpClient, noRegistry),
    NodeCrypto.layer,
    host,
  ]);

/** The folders a probe may use, under the extension's own data folder. */
const probeHost = (folder: string) =>
  Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHostFromConfig.make({
      cwd: folder,
      baseDir: folder,
      stateDir: NodePath.join(folder, "state"),
      providerStatusCacheDir: NodePath.join(folder, "cache"),
      attachmentsDir: NodePath.join(folder, "attachments"),
    }),
  );

export const hostEnvironment = Effect.gen(function* () {
  const {
    [THREAD_CREDENTIAL_ENV]: _credential,
    [THREAD_HOME_ENV]: _home,
    [THREAD_SOCKET_ENV]: _socket,
    ...environment
  } = yield* HostProcess.Environment;
  return environment;
});

const resolvedAgent = (agent: Agent, home: string): Agent => ({
  ...agent,
  program: expandHomePath(agent.program.trim(), home),
});

/** Kiro and fx read their sign-in and models from their own commands, as upstream's drivers do. */
export const probe = (agent: Agent, folder: string) =>
  Effect.gen(function* () {
    const resolved = resolvedAgent(agent, yield* HostProcess.HomeDirectory);
    switch (resolved.driver) {
      case "kiro":
        return yield* checkKiroProviderStatus(kiroSettingsFor(resolved), yield* hostEnvironment);
      case "fx":
        return yield* checkFxProviderStatus(fxSettingsFor(resolved), yield* hostEnvironment);
      default:
        return yield* check(resolved, folder);
    }
  }).pipe(Effect.scoped, Effect.provide(catalogOver(probeHost(folder))));

const check = Effect.fn("agent-acp.probe")(function* (agent: Agent, cwd: string) {
  const settings = settingsFor(agent);
  const environment = yield* hostEnvironment;
  const instanceId = instanceIdOf(agent);
  const identity = {
    instanceId,
    displayName: agent.name,
    accentColor: undefined,
    continuationKey: `acp:${agent.id}`,
  };
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const registry = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const inspected = yield* Effect.result(registry.inspect(settings, environment));
  if (Result.isFailure(inspected) || inspected.success.status !== "ready") {
    return buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings,
      checkedAt,
      inspection: Result.isFailure(inspected)
        ? { status: "failed", message: inspected.failure.message }
        : inspected.success,
    });
  }
  const probed = yield* Effect.result(
    probeAcpRegistryConfiguration({
      instanceId,
      settings,
      cwd,
      environment: providerProbeEnvironment(environment),
    }),
  );
  return buildCheckedAcpRegistrySnapshot({
    ...identity,
    settings,
    checkedAt,
    inspection: inspected.success,
    ...(Result.isFailure(probed) ? { probeError: probed.failure } : { probe: probed.success }),
  });
});

/** A known agent that is off, listed from its program on PATH alone. */
export const offDescriptor = (agent: Chosen): Provider.Descriptor => ({
  id: instanceIdOf(agent),
  name: agent.name,
  ...driverOf(agent),
  ...(agent.description ? { description: agent.description } : {}),
  ...(agent.accentColor ? { accentColor: agent.accentColor } : {}),
  ...(agent.unattended ? { unattended: agent.unattended } : {}),
  available: false,
  reason: `${agent.name} is off. Add "${agent.id}" to the agent-acp.enabled setting to turn it on.`,
  installed: true,
  models: [],
});

type Checked = Pick<
  ServerProvider,
  "installed" | "auth" | "status" | "message" | "version" | "models" | "slashCommands"
>;

export const descriptorFor = (
  agent: Chosen,
  provider: Checked | undefined,
): Provider.Descriptor => {
  const reason =
    provider === undefined
      ? `Checking whether ${agent.name} can run.`
      : !provider.installed
        ? `${agent.name} (\`${agent.program}\`) was not found. Install it, or set its program in ${agent.known ? "agent-acp.programs" : "agent-acp.agents"}.`
        : provider.auth.status === "unauthenticated"
          ? `${agent.name} is not signed in. Sign in with \`${agent.program}\` in a terminal, then agent-acp.refresh.`
          : provider.status === "error" || provider.status === "warning"
            ? (provider.message ?? `${agent.program} could not be checked.`)
            : undefined;
  return {
    id: instanceIdOf(agent),
    name: agent.name,
    ...driverOf(agent),
    ...(agent.description ? { description: agent.description } : {}),
    ...(agent.accentColor ? { accentColor: agent.accentColor } : {}),
    ...(agent.unattended ? { unattended: agent.unattended } : {}),
    available: reason === undefined,
    ...(reason === undefined ? {} : { reason }),
    ...(provider === undefined
      ? {}
      : {
          installed: provider.installed,
          ...(provider.version === null ? {} : { version: provider.version }),
          auth: provider.auth,
          compactsContext: provider.slashCommands.some(({ name }) => name === "compact"),
        }),
    models: provider?.models ?? [],
  };
};

export const adapterFor = (agent: Agent, descriptor: Provider.Descriptor) =>
  Effect.gen(function* () {
    const resolved = resolvedAgent(agent, yield* HostProcess.HomeDirectory);
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const { driver } = driverOf(resolved);
    const common = {
      instanceId: instanceIdOf(resolved),
      environment: yield* hostEnvironment,
      selfInvocation: yield* resolveSelfInvocation(),
      nativeLogging: (threadId: Parameters<typeof makeNativeLogger>[0]["threadId"]) =>
        makeNativeLogger({ nativeEventLogger: loggers.native, provider: driver, threadId }),
    };
    switch (resolved.driver) {
      case "kiro":
        return yield* makeKiroAdapter({
          ...common,
          settings: kiroSettingsFor(resolved),
          defaultModel: Effect.succeed(kiroDefaultModelId(descriptor.models ?? [])),
        });
      case "fx": {
        const settings = fxSettingsFor(resolved);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* makeFxAdapter({
          ...common,
          settings,
          defaultChoice: (cwd) =>
            readFxDefaultChoice(settings, common.environment, cwd).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
        });
      }
      default:
        return yield* makeAcpRegistryAdapter({
          ...common,
          settings: settingsFor(resolved),
          version: descriptor.version,
        });
    }
  }).pipe(Effect.provide(catalogOver(ProviderHostFromConfig.layer)));
