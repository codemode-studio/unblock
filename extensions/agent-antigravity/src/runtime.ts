import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@unblock/orchestration-contracts";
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
  catalogModels,
  type Chosen,
  classifyAntigravityPromptFailure,
  DEFAULT_IDENTITY,
  DRIVER,
  type Identity,
  parseAntigravityUsageOutput,
  type Probed,
  splitLaunchArguments,
} from "./antigravity.ts";

const PROBE_TIMEOUT = "10 seconds";
const USAGE_TIMEOUT = "10 seconds";
const LINUX_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
] as const;

const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

const resolveLinuxCaBundle = (env: NodeJS.ProcessEnv): string | undefined => {
  if (env.SSL_CERT_FILE?.trim()) return env.SSL_CERT_FILE;
  if (process.platform !== "linux") return undefined;
  return LINUX_CA_BUNDLES.find((candidate) => NodeFS.existsSync(candidate));
};

const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? expandHomePath(trimmed, userHome) : "";
};

const resolveProgram = (rawProgram: string, userHome: string): string => {
  const trimmed = rawProgram.trim() || "agy";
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
    const caBundle = resolveLinuxCaBundle(base);
    const home = resolveHome(chosen.home, yield* HostProcess.HomeDirectory);
    return {
      ...base,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      ...(home ? { GEMINI_HOME: home } : {}),
      ...(caBundle ? { SSL_CERT_FILE: caBundle } : {}),
    } satisfies NodeJS.ProcessEnv;
  });

const acpArgsFor = (chosen: Chosen): ReadonlyArray<string> => [
  "acp",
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
        description: "Antigravity runs directly from its local agy executable.",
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
    return /\b(?:auth(?:entication)?_required|not signed in|sign in|login required|unauthenticated|could not complete authentication)\b/iu.test(
      text,
    );
  }
  return false;
};

export const probe = Effect.fn("agent-antigravity.probe")(function* (
  chosen: Chosen,
  folder: string,
  identity: Identity = DEFAULT_IDENTITY,
) {
  const userHome = yield* HostProcess.HomeDirectory;
  const program = resolveProgram(chosen.program, userHome);
  const customHome = resolveHome(chosen.home, userHome);
  const env = providerProbeEnvironment(yield* hostEnvironment(chosen));

  const run = (args: ReadonlyArray<string>, timeout: "10 seconds" = PROBE_TIMEOUT) =>
    spawnAndCollect(program, ChildProcess.make(program, args, { env, extendEnv: false })).pipe(
      Effect.timeoutOption(timeout),
      Effect.result,
    );

  const versionRes = yield* run(["--version"]);
  if (Result.isFailure(versionRes)) {
    const missing = isCommandMissingCause(versionRes.failure);
    return {
      version: null,
      models: catalogModels,
      installed: !missing,
      reason: missing
        ? program === "agy"
          ? "Antigravity (`agy`) is not on PATH. Install it, or set agent-antigravity.program to where it is."
          : `${program} was not found. Set agent-antigravity.program to the agy program, or clear it to use the one on PATH.`
        : `${program} could not be run: ${versionRes.failure.message}`,
    } satisfies Probed;
  }
  if (Option.isNone(versionRes.success)) {
    return {
      version: null,
      models: catalogModels,
      installed: true,
      reason: `${program} --version did not finish within ${PROBE_TIMEOUT}.`,
    } satisfies Probed;
  }
  const ranVersion = versionRes.success.value;
  if (ranVersion.code !== 0) {
    const detail = firstLine(ranVersion.stderr) || firstLine(ranVersion.stdout);
    return {
      version: null,
      models: catalogModels,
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
  let models: ReadonlyArray<ServerProviderModel> = catalogModels;

  if (Result.isFailure(acpProbe)) {
    if (isAuthError(acpProbe.failure)) {
      const login = customHome ? `GEMINI_HOME=${customHome} ${program} login` : `${program} login`;
      return {
        version,
        models,
        installed: true,
        auth: { status: "unauthenticated" },
        reason: `Antigravity is not signed in. Run \`${login}\` in a terminal, then agent-antigravity.refresh.`,
      } satisfies Probed;
    }
    const detail = firstLine(acpProbe.failure.message);
    return {
      version,
      models,
      installed: true,
      auth,
      reason: detail || `${program} acp could not be checked.`,
    } satisfies Probed;
  }

  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  auth = { status: "authenticated", label: "Google" };
  if (acpProbe.success.probe.models.length > 0) {
    models = buildCheckedAcpRegistrySnapshot({
      instanceId: identity.id,
      displayName: identity.name,
      accentColor: identity.accentColor,
      continuationKey: `antigravity:${identity.id}`,
      settings,
      checkedAt,
      inspection: {
        status: "ready",
        distribution: "local",
        agentId: "antigravity",
        version,
        launchIdentity: `${program} ${acpArgsFor(chosen).join(" ")}`,
      },
      probe: acpProbe.success,
    }).models;
  }

  const usageRes = yield* run(["usage", "--json"], USAGE_TIMEOUT);
  const usageLimits =
    Result.isSuccess(usageRes) &&
    Option.isSome(usageRes.success) &&
    usageRes.success.value.code === 0
      ? parseAntigravityUsageOutput(usageRes.success.value.stdout, checkedAt)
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
            authMethodId: "oauth-personal",
            authenticateEagerly: true,
            resumeMethod: "resume",
            cancelBehavior: "wait-for-prompt",
            acceptsUnadvertisedHttpMcp: true,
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
        wakeOnDetachedRequest: true,
        replyEndsWithUsageUpdate: true,
        enablePostSettleContinuation: true,
        deferFinalizeForBackgroundWork: true,
        followAgentWorkState: true,
        preferResumeSession: true,
        resolveModelId: (selection) =>
          selection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : selection.model,
        promptFailure: (cause) => classifyAntigravityPromptFailure(cause),
        makeRuntime,
      },
    });
  }).pipe(Effect.provide(ProviderHostFromConfig.layer));
