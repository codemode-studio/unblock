import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type {
  CodexSettings,
  ModelSelection,
  ServerProviderModel,
} from "@unblock/orchestration-contracts";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as TextWriter from "@unblock/orchestration/host/text-writer";
import * as CodexAdapter from "@unblock/orchestration/orchestration/Adapters/CodexAdapter";
import { layerAppServerClientFactory } from "@unblock/orchestration/orchestration/Adapters/CodexAdapterSupport";
import * as ServerSettings from "@unblock/orchestration/serverSettings";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import { applyCodexModelCatalog } from "@unblock/orchestration/provider/codexModelCatalog";
import { checkCodexProviderStatus } from "@unblock/orchestration/provider/CodexProvider";
import { makeCodexTextGeneration } from "@unblock/orchestration/textGeneration/CodexTextGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { BUNDLED, type Catalog, DEFAULT_IDENTITY, type Identity, type Probed } from "./codex.ts";
import { codexHostEnvironment } from "./environment.ts";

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

export const probe = Effect.fn("agent-codex.probe")(function* (
  settings: CodexSettings,
  known: Catalog = BUNDLED,
) {
  const home = yield* HostProcess.HomeDirectory;
  const fileSystem = yield* FileSystem.FileSystem;
  const { environment, homePath } = yield* codexHostEnvironment(settings.homePath);
  const resolved: CodexSettings = {
    ...settings,
    binaryPath: expandHomePath(settings.binaryPath, home),
    homePath,
  };
  const draft = yield* checkCodexProviderStatus(resolved, undefined, environment);
  const discovered = applyCodexModelCatalog(draft, known.catalog).models;
  const models = discovered.length > 0 ? discovered : known.models;
  const checked: Probed = {
    version: draft.version,
    models,
    installed: draft.installed,
    auth: draft.auth,
  };
  if (!draft.installed) {
    return { ...checked, reason: missing(resolved.binaryPath) } satisfies Probed;
  }
  if (draft.auth.status === "unauthenticated") {
    return { ...checked, reason: signIn(resolved) } satisfies Probed;
  }
  if (draft.status === "error") {
    if (homePath && !(yield* fileSystem.exists(homePath).pipe(Effect.orElseSucceed(() => false)))) {
      return {
        ...checked,
        auth: { status: "unauthenticated" },
        reason: signIn(resolved),
      } satisfies Probed;
    }
    return {
      ...checked,
      reason: draft.message ?? `${resolved.binaryPath} could not be checked.`,
    } satisfies Probed;
  }
  return {
    ...checked,
    ...(draft.usageLimits === undefined ? {} : { usageLimits: draft.usageLimits }),
  } satisfies Probed;
});

export const adapterFor = (
  settings: CodexSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
  models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>,
) =>
  Effect.gen(function* () {
    const { environment, homePath } = yield* codexHostEnvironment(settings.homePath);
    return yield* CodexAdapter.createCodexAdapter(
      {
        instanceId: identity.id,
        displayName: identity.id === DEFAULT_IDENTITY.id ? undefined : identity.name,
        environment: [],
        enabled: true,
        config: { ...settings, homePath },
      },
      { onUsageLimits, ...(models === undefined ? {} : { models }) },
    ).pipe(
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provide(
        Layer.mergeAll(layerAppServerClientFactory, NodeCrypto.layerDigest, ServerSettings.layer),
      ),
    );
  });

const smallModel = (identity: Identity): ModelSelection => ({
  instanceId: identity.id,
  model: DEFAULT_TEXT_GENERATION_MODEL,
});

export const textGenerationFor = (settings: CodexSettings, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.gen(function* () {
    const { environment, homePath } = yield* codexHostEnvironment(settings.homePath);
    const home = yield* HostProcess.HomeDirectory;
    const codex = yield* makeCodexTextGeneration(
      { ...settings, binaryPath: expandHomePath(settings.binaryPath, home), homePath },
      environment,
    );
    return TextWriter.withDefaultModel(codex, smallModel(identity));
  });
