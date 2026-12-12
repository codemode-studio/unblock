import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV } from "@unblock/contracts/kernel";
import type { CodexSettings, ModelSelection } from "@unblock/orchestration-contracts";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import type * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import * as CodexAdapterV2 from "@unblock/orchestration/orchestration-v2/Adapters/CodexAdapterV2";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import { applyCodexModelCatalog } from "@unblock/orchestration/provider/codexModelCatalog";
import { checkCodexProviderStatus } from "@unblock/orchestration/provider/CodexProvider";
import { makeCodexTextGeneration } from "@unblock/orchestration/textGeneration/CodexTextGeneration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { catalog, catalogModels, type Probed } from "./codex.ts";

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
  const checked: Probed = {
    version: draft.version,
    models,
    installed: draft.installed,
    auth: draft.auth,
    ...(draft.usageLimits === undefined ? {} : { usageLimits: draft.usageLimits }),
  };
  if (!draft.installed) {
    return { ...checked, reason: missing(settings.binaryPath) } satisfies Probed;
  }
  if (draft.auth.status === "unauthenticated") {
    return { ...checked, reason: signIn(settings) } satisfies Probed;
  }
  if (draft.status === "error") {
    return {
      ...checked,
      reason: draft.message ?? `${settings.binaryPath} could not be checked.`,
    } satisfies Probed;
  }
  return checked;
});

export const adapterFor = (
  settings: CodexSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
) =>
  CodexAdapterV2.createCodexAdapterV2(
    {
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: settings,
    },
    { onUsageLimits },
  ).pipe(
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
