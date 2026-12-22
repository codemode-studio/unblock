import {
  type ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  type ModelSelection,
  type ServerProviderAuth,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as ClaudeUsage from "@unblock/orchestration/host/claude-usage";
import * as TextWriter from "@unblock/orchestration/host/text-writer";
import * as ClaudeAdapter from "@unblock/orchestration/orchestration/Adapters/ClaudeAdapter";
import type { ClaudeModelCatalog } from "@unblock/orchestration/provider/ClaudeModelCatalog";
import {
  type ClaudeScopedLimitNames,
  makeClaudeScopedLimitNames,
} from "@unblock/orchestration/provider/claudeUsageLimits";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "@unblock/orchestration/provider/Drivers/ClaudeHome";
import * as ServerSettings from "@unblock/orchestration/serverSettings";
import { makeClaudeTextGeneration } from "@unblock/orchestration/textGeneration/ClaudeTextGeneration";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import {
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@unblock/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DEFAULT_IDENTITY, type Identity, type Probed } from "./claude.ts";
import { claudeHostEnvironment } from "./environment.ts";

const PROBE_TIMEOUT = "10 seconds";
const AuthStatus = Schema.fromJsonString(
  Schema.Struct({
    loggedIn: Schema.Boolean,
    email: Schema.optional(Schema.String),
    subscriptionType: Schema.optional(Schema.String),
    authMethod: Schema.optional(Schema.String),
  }),
);
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

const toTitleCaseWords = (value: string) =>
  value
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");

const subscriptionLabel = (subscriptionType: string | undefined): string | undefined => {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  switch (normalized) {
    case "claudemaxsubscription":
    case "claudemax5xsubscription":
    case "max":
    case "maxplan":
    case "max5":
      return "Claude Max";
    case "claudemax20xsubscription":
    case "max20":
      return "Claude Ultra";
    case "claudeenterprisesubscription":
    case "enterprise":
      return "Claude Enterprise";
    case "claudeteamsubscription":
    case "team":
      return "Claude Team";
    case "claudeprosubscription":
    case "pro":
      return "Claude Pro";
    case "claudefreesubscription":
    case "free":
      return "Claude Free";
    default:
      return `Claude ${toTitleCaseWords(subscriptionType!)}`;
  }
};

const label = (status: typeof AuthStatus.Type) =>
  status.authMethod?.toLowerCase().replaceAll(/[\s_-]/g, "") === "apikey"
    ? "Claude API Key"
    : subscriptionLabel(status.subscriptionType);

const authOf = (status: typeof AuthStatus.Type | undefined): ServerProviderAuth => {
  if (status === undefined) return { status: "unknown" };
  if (!status.loggedIn) return { status: "unauthenticated" };
  const named = label(status);
  const email = status.email?.trim();
  return {
    status: "authenticated",
    ...(named === undefined ? {} : { label: named }),
    ...(email ? { email } : {}),
  };
};

export const probe = Effect.fn("agent-claude.probe")(function* (
  settings: ClaudeSettings,
  scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
) {
  const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
    settings.homePath,
  );
  const resolvedSettings: ClaudeSettings = { ...settings, homePath };
  const base = yield* mergeClaudeProcessEnvironment(resolvedSettings, undefined, hostEnvironment);
  const environment = providerProbeEnvironment(
    yield* makeClaudeEnvironment(resolvedSettings, base),
  );
  const program = expandHomePath(settings.binaryPath, yield* HostProcess.HomeDirectory);
  const run = (args: ReadonlyArray<string>) =>
    spawnAndCollect(
      program,
      ChildProcess.make(program, args, { env: environment, extendEnv: false }),
    ).pipe(Effect.timeoutOption(PROBE_TIMEOUT), Effect.result);

  const version = yield* run(["--version"]);
  if (Result.isFailure(version)) {
    return {
      version: null,
      installed: !isCommandMissingCause(version.failure),
      reason: isCommandMissingCause(version.failure)
        ? program === "claude"
          ? "Claude Code (`claude`) is not on PATH. Install it, or set agent-claude.program to where it is."
          : `${program} was not found. Set agent-claude.program to the claude program, or clear it to use the one on PATH.`
        : `${program} could not be run: ${version.failure.message}`,
    } satisfies Probed;
  }
  if (Option.isNone(version.success)) {
    return {
      version: null,
      reason: `${program} --version did not finish within ${PROBE_TIMEOUT}.`,
    } satisfies Probed;
  }
  const ran = version.success.value;
  if (ran.code !== 0) {
    const detail = firstLine(ran.stderr) || firstLine(ran.stdout);
    return {
      version: null,
      installed: true,
      reason: `${program} --version failed with exit code ${ran.code}${detail ? `: ${detail}` : "."}`,
    } satisfies Probed;
  }
  const parsed = parseCliVersionResult(ran);

  const ranAuth = yield* run(["auth", "status", "--json"]);
  const status =
    Result.isSuccess(ranAuth) && Option.isSome(ranAuth.success)
      ? Option.getOrUndefined(decodeAuthStatus(ranAuth.success.value.stdout))
      : undefined;
  const auth = authOf(status);
  if (status?.loggedIn === false) {
    const login =
      environment.CLAUDE_CONFIG_DIR === undefined
        ? `${program} auth login`
        : `CLAUDE_CONFIG_DIR=${environment.CLAUDE_CONFIG_DIR} ${program} auth login`;
    return {
      version: parsed,
      installed: true,
      auth,
      reason: `Claude Code is not signed in. Run \`${login}\` in a terminal, then agent-claude.refresh.`,
    } satisfies Probed;
  }
  const normalizedMethod = status?.authMethod?.toLowerCase().replaceAll(/[\s_-]/g, "");
  const skipsUsageProbe = normalizedMethod === "apikey" || normalizedMethod === "thirdparty";
  const usageLimits =
    status?.loggedIn === true && !skipsUsageProbe
      ? yield* ClaudeUsage.probeClaudeUsageLimits(
          { ...resolvedSettings, binaryPath: program },
          providerProbeEnvironment(base),
          scopedLimitNames ?? (yield* makeClaudeScopedLimitNames),
        )
      : undefined;
  return {
    version: parsed,
    installed: true,
    auth,
    ...(usageLimits === undefined ? {} : { usageLimits }),
  } satisfies Probed;
});

export const adapterFor = (
  settings: ClaudeSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
  scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
  modelCatalog?: Effect.Effect<ClaudeModelCatalog>,
  mcpOnFirstUse: Effect.Effect<boolean> = Effect.succeed(false),
) =>
  Effect.gen(function* () {
    const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
      settings.homePath,
    );
    const layerQuerySettings = Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Effect.map(mcpOnFirstUse, (mcpGatewayEnabled) => ({
        ...DEFAULT_SERVER_SETTINGS,
        mcpGatewayEnabled,
      })),
      updateSettings: ServerSettings.refuseUpdate,
      streamChanges: Stream.empty,
      subscribeChanges: Effect.succeed(Stream.empty),
    });
    return yield* ClaudeAdapter.createClaudeAdapter(
      {
        instanceId: identity.id,
        displayName: identity.id === DEFAULT_IDENTITY.id ? undefined : identity.name,
        environment: [],
        enabled: true,
        config: { ...settings, homePath },
      },
      {
        onUsageLimits,
        ...(scopedLimitNames === undefined ? {} : { scopedLimitNames }),
        ...(modelCatalog === undefined ? {} : { modelCatalog }),
      },
    ).pipe(
      Effect.provideService(HostProcess.Environment, hostEnvironment),
      Effect.provide(ClaudeAdapter.layerQueryRunner.pipe(Layer.provide(layerQuerySettings))),
    );
  });

const smallModel = (identity: Identity): ModelSelection => ({
  instanceId: identity.id,
  model: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ClaudeAdapter.CLAUDE_PROVIDER] ?? "haiku",
});

export const textGenerationFor = (
  settings: ClaudeSettings,
  identity: Identity = DEFAULT_IDENTITY,
  modelCatalog?: Effect.Effect<ClaudeModelCatalog>,
) =>
  Effect.gen(function* () {
    const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
      settings.homePath,
    );
    const resolvedSettings: ClaudeSettings = { ...settings, homePath };
    const environment = yield* mergeClaudeProcessEnvironment(
      resolvedSettings,
      undefined,
      hostEnvironment,
    );
    const binaryPath = expandHomePath(settings.binaryPath, yield* HostProcess.HomeDirectory);
    const claude = yield* makeClaudeTextGeneration(
      { ...resolvedSettings, binaryPath },
      environment,
      modelCatalog,
    );
    return TextWriter.withDefaultModel(claude, smallModel(identity));
  });
