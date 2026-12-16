import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import {
  type ClaudeSettings,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  type ModelSelection,
  type ServerProviderAuth,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as TextWriter from "@unblock/orchestration/host/text-writer";
import * as ClaudeAdapterV2 from "@unblock/orchestration/orchestration/Adapters/ClaudeAdapterV2";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "@unblock/orchestration/provider/Drivers/ClaudeHome";
import { makeClaudeTextGeneration } from "@unblock/orchestration/textGeneration/ClaudeTextGeneration";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import {
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@unblock/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { DEFAULT_IDENTITY, type Identity, type Probed } from "./claude.ts";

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

const label = (status: typeof AuthStatus.Type) =>
  status.authMethod?.toLowerCase().replaceAll(/[\s_-]/g, "") === "apikey"
    ? "Claude API Key"
    : status.subscriptionType === undefined || status.subscriptionType.trim() === ""
      ? undefined
      : `Claude ${status.subscriptionType.trim().replace(/^./, (first) => first.toUpperCase())}`;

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

export const probe = Effect.fn("agent-claude.probe")(function* (settings: ClaudeSettings) {
  const base = yield* mergeClaudeProcessEnvironment(
    settings,
    undefined,
    yield* HostProcess.Environment,
  );
  const environment = providerProbeEnvironment(yield* makeClaudeEnvironment(settings, base));
  const program = settings.binaryPath;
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
  return { version: parsed, installed: true, auth } satisfies Probed;
});

export const adapterFor = (
  settings: ClaudeSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
) =>
  ClaudeAdapterV2.createClaudeAdapterV2(
    {
      instanceId: identity.id,
      displayName: identity.id === DEFAULT_IDENTITY.id ? undefined : identity.name,
      environment: [],
      enabled: true,
      config: settings,
    },
    { onUsageLimits },
  ).pipe(Effect.provide(ClaudeAdapterV2.layerQueryRunner));

const smallModel = (identity: Identity): ModelSelection => ({
  instanceId: identity.id,
  model: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ClaudeAdapterV2.CLAUDE_PROVIDER] ?? "haiku",
});

export const textGenerationFor = (
  settings: ClaudeSettings,
  identity: Identity = DEFAULT_IDENTITY,
) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...environment
    } = yield* mergeClaudeProcessEnvironment(settings, undefined, yield* HostProcess.Environment);
    const claude = yield* makeClaudeTextGeneration(settings, environment);
    return TextWriter.withDefaultModel(claude, smallModel(identity));
  });
