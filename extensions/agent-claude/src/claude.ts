import { THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV } from "@unblock/contracts/kernel";
import type * as Provider from "@unblock/extension-threads/Provider";
import {
  ClaudeSettings,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  type ModelSelection,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import type * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import * as ClaudeAdapterV2 from "@unblock/orchestration/orchestration-v2/Adapters/ClaudeAdapterV2";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeModelsForVersion,
} from "@unblock/orchestration/provider/ClaudeModelCatalog";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "@unblock/orchestration/provider/Drivers/ClaudeHome";
import { makeClaudeTextGeneration } from "@unblock/orchestration/textGeneration/ClaudeTextGeneration";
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

export interface Chosen {
  readonly program: string;
  readonly launchArguments: string;
  readonly home: string;
}

export const settingsFor = (chosen: Chosen): ClaudeSettings =>
  Schema.decodeSync(ClaudeSettings)({
    binaryPath: chosen.program,
    launchArgs: chosen.launchArguments,
    homePath: chosen.home,
  });

export interface Probed {
  readonly version: string | null;
  readonly reason?: string;
}

const PROBE_TIMEOUT = "10 seconds";
const AuthStatus = Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean }));
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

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
      reason: `${program} --version failed with exit code ${ran.code}${detail ? `: ${detail}` : "."}`,
    } satisfies Probed;
  }
  const parsed = parseCliVersionResult(ran);

  const auth = yield* run(["auth", "status", "--json"]);
  const signedOut =
    Result.isSuccess(auth) &&
    Option.isSome(auth.success) &&
    Option.exists(decodeAuthStatus(auth.success.value.stdout), (status) => !status.loggedIn);
  if (signedOut) {
    const login =
      environment.CLAUDE_CONFIG_DIR === undefined
        ? `${program} auth login`
        : `CLAUDE_CONFIG_DIR=${environment.CLAUDE_CONFIG_DIR} ${program} auth login`;
    return {
      version: parsed,
      reason: `Claude Code is not signed in. Run \`${login}\` in a terminal, then agent-claude.refresh.`,
    } satisfies Probed;
  }
  return { version: parsed } satisfies Probed;
});

export const descriptorFor = (probed: Probed): Provider.Descriptor => ({
  id: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  name: "Claude Code",
  driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
  capabilities: ClaudeAdapterV2.ClaudeProviderCapabilitiesV2,
  available: probed.reason === undefined,
  ...(probed.reason === undefined ? {} : { reason: probed.reason }),
  models: resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, probed.version),
  textGeneration: true,
  configPaths: [".claude/", ".mcp.json"],
});

export const adapterFor = (settings: ClaudeSettings) =>
  ClaudeAdapterV2.createClaudeAdapterV2(
    {
      instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: settings,
    },
    {},
  ).pipe(Effect.provide(ClaudeAdapterV2.layerQueryRunner));

const smallModel: ModelSelection = {
  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  model: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ClaudeAdapterV2.CLAUDE_PROVIDER] ?? "haiku",
};

const onSmallModel = <I extends { readonly modelSelection?: ModelSelection | undefined }>(
  input: I,
) => ({
  ...input,
  modelSelection: smallModel,
});

export const textGenerationFor = (settings: ClaudeSettings) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_SOCKET_ENV]: _socket,
      ...environment
    } = yield* mergeClaudeProcessEnvironment(settings, undefined, yield* HostProcess.Environment);
    const claude = yield* makeClaudeTextGeneration(settings, environment);
    return {
      generateCommitMessage: (input) => claude.generateCommitMessage(onSmallModel(input)),
      generatePrContent: (input) => claude.generatePrContent(onSmallModel(input)),
      generateBranchName: (input) => claude.generateBranchName(onSmallModel(input)),
      generateThreadTitle: (input: OrchestrationRuntime.TitleInput) =>
        claude.generateThreadTitle(onSmallModel(input)),
      generateReviewGuide: (input) => claude.generateReviewGuide(onSmallModel(input)),
      generateTranscriptionPostProcessing: (input) =>
        claude.generateTranscriptionPostProcessing(onSmallModel(input)),
    } satisfies OrchestrationRuntime.TextWriter;
  });
