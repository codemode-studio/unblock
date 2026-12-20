import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import type { ServerProviderAuth, ServerProviderModel } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { resolveSelfInvocation } from "@unblock/orchestration-shared/nodeRuntime";
import { resolveSpawnCommand } from "@unblock/orchestration-shared/shell";
import * as ProviderHostFromConfig from "@unblock/orchestration/host/provider-host-from-config";
import * as EffectAcpErrors from "@unblock/effect-acp/errors";
import * as AcpSessionRuntime from "@unblock/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "@unblock/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@unblock/provider-acp/server/nativeLogging";
import * as AcpRegistrySupport from "@unblock/provider-acp-registry/server/AcpRegistrySupport";
import { buildCheckedAcpRegistrySnapshot } from "@unblock/provider-acp-registry/server/driver";
import { probeAcpRegistryConfiguration } from "@unblock/provider-acp-registry/server/probe";
import { AcpRegistrySettings } from "@unblock/provider-acp-registry/settings";
import * as ProviderEventLoggers from "@unblock/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@unblock/provider-core/server/ProviderHost";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import {
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@unblock/provider-core/server/snapshotProbe";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  capabilities,
  type Chosen,
  classifyGrokPromptFailure,
  DEFAULT_IDENTITY,
  DRIVER,
  type Identity,
  parseGrokModelsOutput,
  parseGrokUsageOutput,
  type Probed,
  splitLaunchArguments,
} from "./grok.ts";

const PROBE_TIMEOUT = "10 seconds";
const USAGE_TIMEOUT = "8 seconds";

const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? expandHomePath(trimmed, userHome) : "";
};

const resolveProgram = (rawProgram: string, userHome: string): string => {
  const trimmed = rawProgram.trim() || "grok";
  return expandHomePath(trimmed, userHome);
};

const hostEnvironment = (chosen: Chosen) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...base
    } = yield* HostProcess.Environment;
    const home = resolveHome(chosen.home, yield* HostProcess.HomeDirectory);
    return {
      ...base,
      GROK_DISABLE_AUTOUPDATER: "1",
      ...(home ? { GROK_HOME: home } : {}),
    } satisfies NodeJS.ProcessEnv;
  });

const acpArgsFor = (chosen: Chosen): ReadonlyArray<string> => [
  "agent",
  "stdio",
  ...splitLaunchArguments(chosen.launchArguments),
];

const acpSettingsFor = (chosen: Chosen, program: string): AcpRegistrySettings =>
  Schema.decodeSync(AcpRegistrySettings)({
    source: "local",
    commandPath: program,
    commandArgs: acpArgsFor(chosen),
  });

const noRegistry = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        description: "Grok Build runs directly from its local grok executable.",
      }),
    }),
  ),
);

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

const catalogOver = <E, R>(host: Layer.Layer<ProviderHost.ProviderHost, E, R>) =>
  Layer.provideMerge(AcpRegistrySupport.layerFromHost, [
    Layer.succeed(HttpClient.HttpClient, noRegistry),
    NodeCrypto.layer,
    host,
  ]);

const isAuthError = (cause: unknown): boolean => {
  if (typeof cause === "object" && cause !== null) {
    const rec = cause as Record<string, unknown>;
    if (rec.code === -32000 || rec.reason === "authentication_failed") return true;
    const text = String(rec.errorMessage ?? rec.message ?? rec.stderr ?? "");
    return /\b(?:auth(?:entication)?_required|not signed in|sign in|login required|unauthenticated|grok login|could not complete authentication)\b/iu.test(
      text,
    );
  }
  return false;
};

export const probe = Effect.fn("agent-grok.probe")(function* (
  chosen: Chosen,
  folder: string,
  identity: Identity = DEFAULT_IDENTITY,
) {
  const userHome = yield* HostProcess.HomeDirectory;
  const program = resolveProgram(chosen.program, userHome);
  const customHome = resolveHome(chosen.home, userHome);
  const env = providerProbeEnvironment(yield* hostEnvironment(chosen));

  const run = (args: ReadonlyArray<string>, timeout: "10 seconds" | "8 seconds" = PROBE_TIMEOUT) =>
    spawnAndCollect(program, ChildProcess.make(program, args, { env, extendEnv: false })).pipe(
      Effect.timeoutOption(timeout),
      Effect.result,
    );

  const versionRes = yield* run(["--version"]);
  if (Result.isFailure(versionRes)) {
    const missing = isCommandMissingCause(versionRes.failure);
    return {
      version: null,
      models: [],
      installed: !missing,
      reason: missing
        ? program === "grok"
          ? "Grok Build (`grok`) is not on PATH. Install it, or set agent-grok.program to where it is."
          : `${program} was not found. Set agent-grok.program to the grok program, or clear it to use the one on PATH.`
        : `${program} could not be run: ${versionRes.failure.message}`,
    } satisfies Probed;
  }
  if (Option.isNone(versionRes.success)) {
    return {
      version: null,
      models: [],
      installed: true,
      reason: `${program} --version did not finish within ${PROBE_TIMEOUT}.`,
    } satisfies Probed;
  }
  const ranVersion = versionRes.success.value;
  if (ranVersion.code !== 0) {
    const detail = firstLine(ranVersion.stderr) || firstLine(ranVersion.stdout);
    return {
      version: null,
      models: [],
      installed: true,
      reason: `${program} --version failed with exit code ${ranVersion.code}${detail ? `: ${detail}` : "."}`,
    } satisfies Probed;
  }
  const version = parseCliVersionResult(ranVersion);

  const settings = acpSettingsFor(chosen, program);
  const acpProbe = yield* probeAcpRegistryConfiguration({
    instanceId: identity.id,
    settings,
    cwd: folder,
    environment: env,
  }).pipe(Effect.scoped, Effect.provide(catalogOver(probeHost(folder))), Effect.result);

  let auth: ServerProviderAuth = { status: "unknown" };
  let models: ReadonlyArray<ServerProviderModel> = [];

  if (Result.isFailure(acpProbe)) {
    if (isAuthError(acpProbe.failure)) {
      const login = customHome ? `GROK_HOME=${customHome} ${program} login` : `${program} login`;
      return {
        version,
        models,
        installed: true,
        auth: { status: "unauthenticated" },
        reason: `Grok Build is not signed in. Run \`${login}\` in a terminal, then agent-grok.refresh.`,
      } satisfies Probed;
    }
    const detail = firstLine(acpProbe.failure.message);
    return {
      version,
      models,
      installed: true,
      auth,
      reason: detail || `${program} agent stdio could not be checked.`,
    } satisfies Probed;
  }

  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  auth = { status: "authenticated", label: "Grok" };
  if (acpProbe.success.probe.models.length > 0) {
    models = buildCheckedAcpRegistrySnapshot({
      instanceId: identity.id,
      displayName: identity.name,
      accentColor: identity.accentColor,
      continuationKey: `grok:${identity.id}`,
      settings,
      checkedAt,
      inspection: {
        status: "ready",
        distribution: "local",
        agentId: "grok",
        version,
        launchIdentity: `${program} ${acpArgsFor(chosen).join(" ")}`,
      },
      probe: acpProbe.success,
    }).models;
  }
  if (models.length === 0) {
    const modelsRes = yield* run(["models"], USAGE_TIMEOUT);
    if (
      Result.isSuccess(modelsRes) &&
      Option.isSome(modelsRes.success) &&
      modelsRes.success.value.code === 0
    ) {
      models = parseGrokModelsOutput(modelsRes.success.value.stdout);
    }
  }

  const usageRes = yield* run(["usage", "--json"], USAGE_TIMEOUT);
  const usageLimits =
    Result.isSuccess(usageRes) &&
    Option.isSome(usageRes.success) &&
    usageRes.success.value.code === 0
      ? parseGrokUsageOutput(usageRes.success.value.stdout, checkedAt)
      : undefined;

  return {
    version,
    models,
    installed: true,
    auth,
    ...(usageLimits === undefined ? {} : { usageLimits }),
  } satisfies Probed;
});

export const adapterFor = (chosen: Chosen, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.gen(function* () {
    const program = resolveProgram(chosen.program, yield* HostProcess.HomeDirectory);
    const args = acpArgsFor(chosen);
    const baseEnv = yield* hostEnvironment(chosen);
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const selfInvocation = yield* resolveSelfInvocation();

    const makeRuntime = (input: AcpAdapterV2RuntimeInput) =>
      Effect.gen(function* () {
        const { processEnvironment, ...runtimeInput } = input;
        const env =
          processEnvironment === undefined ? baseEnv : { ...baseEnv, ...processEnvironment };
        const resolved = yield* resolveSpawnCommand(program, args, { env }).pipe(
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpSpawnError({
                command: program,
                cause,
              }),
          ),
        );
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({
            ...runtimeInput,
            spawn: {
              command: resolved.command,
              args: resolved.args,
              cwd: input.cwd,
              env,
            },
          }),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      });

    return yield* makeAcpAdapterV2({
      instanceId: identity.id,
      selfInvocation,
      nativeLogging: (threadId) =>
        makeNativeLogger({ nativeEventLogger: loggers.native, provider: DRIVER, threadId }),
      flavor: {
        driver: DRIVER,
        capabilities,
        compactViaAdvertisedCommand: true,
        deferMcpTools: "proxy",
        mcpOverHttp: true,
        followAgentWorkState: true,
        preferResumeSession: true,
        promptFailure: (cause) => classifyGrokPromptFailure(cause),
        makeRuntime,
      },
    });
  }).pipe(Effect.provide(ProviderHostFromConfig.layer));
