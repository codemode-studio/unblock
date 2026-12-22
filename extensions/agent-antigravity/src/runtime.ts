import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as ModelCatalog from "@unblock/provider-core/server/ModelCatalog";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import {
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@unblock/provider-core/server/snapshotProbe";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  capabilities,
  BUNDLED,
  type Catalog,
  type Chosen,
  classifyAntigravityPromptFailure,
  DEFAULT_IDENTITY,
  DRIVER,
  type Identity,
  parseAntigravityUsageOutput,
  type Probed,
} from "./antigravity.ts";
import { hostEnvironment, resolveProfile } from "./environment.ts";

const PROBE_TIMEOUT = "10 seconds";
const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

const resolveProgram = (rawProgram: string, userHome: string): string => {
  const trimmed = rawProgram.trim() || "agy";
  return expandHomePath(trimmed, userHome);
};

const acpSettingsFor = (program: string, commandArgs: ReadonlyArray<string>): AcpRegistrySettings =>
  Schema.decodeSync(AcpRegistrySettings)({
    source: "local",
    commandPath: program,
    commandArgs,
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
  known: Catalog = BUNDLED,
) {
  const userHome = yield* HostProcess.HomeDirectory;
  const program = resolveProgram(chosen.program, userHome);
  const profile = resolveProfile(chosen, userHome);
  const customHome = profile.explicitHome;
  const env = providerProbeEnvironment(yield* hostEnvironment(customHome));

  const run = (args: ReadonlyArray<string>, processEnv = env) =>
    spawnAndCollect(
      program,
      ChildProcess.make(program, args, { env: processEnv, extendEnv: false }),
    ).pipe(Effect.timeoutOption(PROBE_TIMEOUT), Effect.result);

  const versionRes = yield* run(["--version"]);
  if (Result.isFailure(versionRes)) {
    const missing = isCommandMissingCause(versionRes.failure);
    return {
      version: null,
      models: known.models,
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
      models: known.models,
      installed: true,
      reason: `${program} --version did not finish within ${PROBE_TIMEOUT}.`,
    } satisfies Probed;
  }
  const ranVersion = versionRes.success.value;
  if (ranVersion.code !== 0) {
    const detail = firstLine(ranVersion.stderr) || firstLine(ranVersion.stdout);
    return {
      version: null,
      models: known.models,
      installed: true,
      reason: `${program} --version failed with exit code ${ranVersion.code}${detail ? `: ${detail}` : "."}`,
    } satisfies Probed;
  }
  const version = parseCliVersionResult(ranVersion);

  const settings = acpSettingsFor(program, profile.acpArgs);
  const acpProbe = yield* probeAcpRegistryConfiguration({
    instanceId: identity.id,
    settings,
    cwd: folder,
    environment: env,
  }).pipe(Effect.scoped, Effect.provide(catalogOver(probeHost(folder))), Effect.result);

  let auth: ServerProviderAuth = { status: "unknown" };
  let models: ReadonlyArray<ServerProviderModel> = known.models;

  if (Result.isFailure(acpProbe)) {
    if (isAuthError(acpProbe.failure)) {
      const reason = customHome
        ? `Sign in to Antigravity in Settings → Providers for GEMINI_HOME=${customHome}.`
        : `Antigravity is not signed in. Run \`${program} login\` in a terminal, then agent-antigravity.refresh.`;
      return {
        version,
        models,
        installed: true,
        auth: { status: "unauthenticated" },
        reason,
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
    const { models: offered } = buildCheckedAcpRegistrySnapshot({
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
        launchIdentity: `${program} ${profile.acpArgs.join(" ")}`,
      },
      probe: acpProbe.success,
    });
    models = ModelCatalog.classifyCatalogModels(offered, known.catalog);
  }

  const usageRes = yield* Effect.scoped(
    Effect.gen(function* () {
      const args = ["usage", "--json"];
      if (!customHome) return yield* run(args);
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "unblock-agy-usage-" });
      const token = "antigravity-oauth-token";
      const candidates = [
        NodePath.join(customHome, "antigravity-cli", token),
        NodePath.join(customHome, "antigravity-acp", token),
      ];
      for (const source of candidates) {
        if (yield* fs.exists(source)) {
          const cli = NodePath.join(home, ".gemini", "antigravity-cli");
          yield* fs.makeDirectory(cli, { recursive: true, mode: 0o700 });
          yield* fs.copyFile(source, NodePath.join(cli, token));
          break;
        }
      }
      return yield* run(args, {
        ...env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
        XDG_CACHE_HOME: NodePath.join(home, ".cache"),
        XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
      });
    }),
  ).pipe(Effect.orElseSucceed(() => undefined));
  const usageLimits =
    usageRes &&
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
    const userHome = yield* HostProcess.HomeDirectory;
    const program = resolveProgram(chosen.program, userHome);
    const { acpArgs: args, explicitHome } = resolveProfile(chosen, userHome);
    const baseEnv = yield* hostEnvironment(explicitHome);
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
