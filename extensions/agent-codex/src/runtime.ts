import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import type {
  CodexSettings,
  ModelSelection,
  ServerProviderModel,
} from "@unblock/orchestration-contracts";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as TextWriter from "@unblock/orchestration/host/text-writer";
import * as CodexAdapterV2 from "@unblock/orchestration/orchestration/Adapters/CodexAdapterV2";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import { applyCodexModelCatalog } from "@unblock/orchestration/provider/codexModelCatalog";
import { checkCodexProviderStatus } from "@unblock/orchestration/provider/CodexProvider";
import { makeCodexTextGeneration } from "@unblock/orchestration/textGeneration/CodexTextGeneration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { catalog, catalogModels, DEFAULT_IDENTITY, type Identity, type Probed } from "./codex.ts";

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
  const home = yield* HostProcess.HomeDirectory;
  const resolved: CodexSettings = {
    ...settings,
    binaryPath: expandHomePath(settings.binaryPath, home),
  };
  const draft = yield* checkCodexProviderStatus(
    resolved,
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
    return { ...checked, reason: missing(resolved.binaryPath) } satisfies Probed;
  }
  if (draft.auth.status === "unauthenticated") {
    return { ...checked, reason: signIn(resolved) } satisfies Probed;
  }
  if (draft.status === "error") {
    return {
      ...checked,
      reason: draft.message ?? `${resolved.binaryPath} could not be checked.`,
    } satisfies Probed;
  }
  return checked;
});

export const adapterFor = (
  settings: CodexSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
  models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>,
) =>
  CodexAdapterV2.createCodexAdapterV2(
    {
      instanceId: identity.id,
      displayName: identity.id === DEFAULT_IDENTITY.id ? undefined : identity.name,
      environment: [],
      enabled: true,
      config: settings,
    },
    { onUsageLimits, ...(models === undefined ? {} : { models }) },
  ).pipe(
    Effect.provide(
      Layer.mergeAll(CodexAdapterV2.layerAppServerClientFactory, NodeCrypto.layerDigest),
    ),
  );

const smallModel = (identity: Identity): ModelSelection => ({
  instanceId: identity.id,
  model: DEFAULT_TEXT_GENERATION_MODEL,
});

export const textGenerationFor = (settings: CodexSettings, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...environment
    } = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const codex = yield* makeCodexTextGeneration(
      { ...settings, binaryPath: expandHomePath(settings.binaryPath, home) },
      environment,
    );
    return TextWriter.withDefaultModel(codex, smallModel(identity));
  });
