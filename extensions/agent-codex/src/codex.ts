import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV } from "@unblock/contracts/kernel";
import type * as Provider from "@unblock/extension-threads/Provider";
import {
  CodexSettings,
  DEFAULT_TEXT_GENERATION_MODEL,
  type ModelSelection,
  type ServerProviderModel,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import type * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import * as CodexAdapterV2 from "@unblock/orchestration/orchestration-v2/Adapters/CodexAdapterV2";
import { applyCodexModelCatalog } from "@unblock/orchestration/provider/codexModelCatalog";
import { checkCodexProviderStatus } from "@unblock/orchestration/provider/CodexProvider";
import {
  BUNDLED_MODEL_MANIFEST,
  resolveProviderCatalog,
} from "@unblock/orchestration/provider/ModelManifest";
import { makeCodexTextGeneration } from "@unblock/orchestration/textGeneration/CodexTextGeneration";
import * as ModelCatalog from "@unblock/provider-core/server/ModelCatalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface Chosen {
  readonly program: string;
  readonly launchArguments: string;
  readonly home: string;
}

export const settingsFor = (chosen: Chosen): CodexSettings =>
  Schema.decodeSync(CodexSettings)({
    binaryPath: chosen.program,
    launchArgs: chosen.launchArguments,
    homePath: chosen.home,
  });

export interface Probed {
  readonly version: string | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly reason?: string;
}

const catalog = resolveProviderCatalog(BUNDLED_MODEL_MANIFEST, CodexAdapterV2.CODEX_DRIVER_KIND);

/** The models Codex is known to run, for when the program cannot be asked. */
export const catalogModels: ReadonlyArray<ServerProviderModel> =
  catalog === null
    ? []
    : catalog.models
        .filter((entry) => entry.status === "current")
        .map((entry) => ModelCatalog.catalogServerModel(catalog, entry));

const missing = (program: string) =>
  program === "codex"
    ? "Codex (`codex`) is not on PATH. Install it, or set agent-codex.program to where it is."
    : `${program} was not found. Set agent-codex.program to the codex program, or clear it to use the one on PATH.`;

const signIn = (settings: CodexSettings) => {
  const login =
    settings.homePath === ""
      ? `${settings.binaryPath} login`
      : `CODEX_HOME=${settings.homePath} ${settings.binaryPath} login`;
  return `Codex is not signed in. Run \`${login}\` in a terminal, then agent-codex.refresh.`;
};

export const probe = Effect.fn("agent-codex.probe")(function* (settings: CodexSettings) {
  const draft = yield* checkCodexProviderStatus(
    settings,
    undefined,
    yield* HostProcess.Environment,
  );
  const discovered = applyCodexModelCatalog(draft, catalog ?? undefined).models;
  const models = discovered.length > 0 ? discovered : catalogModels;
  const version = draft.version;
  if (!draft.installed) {
    return { version, models, reason: missing(settings.binaryPath) } satisfies Probed;
  }
  if (draft.auth.status === "unauthenticated") {
    return { version, models, reason: signIn(settings) } satisfies Probed;
  }
  if (draft.status === "error") {
    return {
      version,
      models,
      reason: draft.message ?? `${settings.binaryPath} could not be checked.`,
    } satisfies Probed;
  }
  return { version, models } satisfies Probed;
});

export const descriptorFor = (probed: Probed): Provider.Descriptor => ({
  id: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  name: "Codex",
  driver: CodexAdapterV2.CODEX_DRIVER_KIND,
  capabilities: CodexAdapterV2.CodexProviderCapabilitiesV2,
  available: probed.reason === undefined,
  ...(probed.reason === undefined ? {} : { reason: probed.reason }),
  models: probed.models,
  textGeneration: true,
  configPaths: [".codex/"],
});

export const adapterFor = (settings: CodexSettings) =>
  CodexAdapterV2.createCodexAdapterV2({
    instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
    displayName: undefined,
    environment: [],
    enabled: true,
    config: settings,
  }).pipe(
    Effect.provide(
      Layer.mergeAll(CodexAdapterV2.layerAppServerClientFactory, NodeCrypto.layerDigest),
    ),
  );

const smallModel: ModelSelection = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: DEFAULT_TEXT_GENERATION_MODEL,
};

const onSmallModel = <I extends { readonly modelSelection?: ModelSelection | undefined }>(
  input: I,
) => ({
  ...input,
  modelSelection: smallModel,
});

export const textGenerationFor = (settings: CodexSettings) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_SOCKET_ENV]: _socket,
      ...environment
    } = yield* HostProcess.Environment;
    const codex = yield* makeCodexTextGeneration(settings, environment);
    return {
      generateCommitMessage: (input) => codex.generateCommitMessage(onSmallModel(input)),
      generatePrContent: (input) => codex.generatePrContent(onSmallModel(input)),
      generateBranchName: (input) => codex.generateBranchName(onSmallModel(input)),
      generateThreadTitle: (input: OrchestrationRuntime.TitleInput) =>
        codex.generateThreadTitle(onSmallModel(input)),
      generateReviewGuide: (input) => codex.generateReviewGuide(onSmallModel(input)),
      generateTranscriptionPostProcessing: (input) =>
        codex.generateTranscriptionPostProcessing(onSmallModel(input)),
    } satisfies OrchestrationRuntime.TextWriter;
  });
