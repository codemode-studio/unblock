import type * as Provider from "@unblock/extension-threads/provider";
import {
  CodexSettings,
  defaultInstanceIdForDriver,
  type OrchestrationV2ProviderCapabilities,
  type ProviderAuthMethod,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import {
  BUNDLED_MODEL_MANIFEST,
  type ModelManifestData,
  resolveProviderCatalog,
} from "@unblock/orchestration/provider/ModelManifest";
import * as ModelCatalog from "@unblock/provider-core/server/ModelCatalog";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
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
  readonly installed?: boolean;
  readonly auth?: ServerProviderAuth;
  readonly usageLimits?: ServerProviderUsageLimits;
  readonly reason?: string;
}

const DRIVER = ProviderDriverKind.make("codex");
const INSTANCE = defaultInstanceIdForDriver(DRIVER);

/** CodexAdapter's capabilities, kept here so offering Codex does not load the adapter. */
const capabilities: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringDuringCompaction: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: true,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: true,
    canForkSubagentThread: true,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
};

/** The catalog a list of models gives, and those to offer when the program cannot be asked. */
export const catalogIn = (manifest: ModelManifestData) => {
  const catalog = resolveProviderCatalog(manifest, DRIVER) ?? undefined;
  const models: ReadonlyArray<ServerProviderModel> =
    catalog === undefined
      ? []
      : catalog.models
          .filter((entry) => entry.status === "current")
          .map((entry) => ModelCatalog.catalogServerModel(catalog, entry));
  return { catalog, models };
};
export type Catalog = ReturnType<typeof catalogIn>;

export const BUNDLED = catalogIn(BUNDLED_MODEL_MANIFEST);

export interface Identity {
  readonly id: ProviderInstanceId;
  readonly name: string;
  readonly accentColor?: string;
  readonly signIn?: Provider.SignInFolder;
}

export const DEFAULT_IDENTITY: Identity = {
  id: INSTANCE,
  name: "Codex",
};

export const AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  { id: "chatgpt", name: "ChatGPT account", description: null, type: "agent" },
  { id: "apiKey", name: "API key", description: null, type: "credentials" },
];

export const descriptorFor = (
  probed: Probed,
  identity: Identity = DEFAULT_IDENTITY,
): Provider.Descriptor => ({
  id: identity.id,
  name: identity.name,
  driver: DRIVER,
  capabilities,
  available: probed.reason === undefined,
  ...(identity.accentColor === undefined ? {} : { accentColor: identity.accentColor }),
  ...(identity.signIn === undefined ? {} : { signIn: identity.signIn }),
  ...(probed.reason === undefined ? {} : { reason: probed.reason }),
  ...(probed.installed === undefined ? {} : { installed: probed.installed }),
  ...(probed.version === null ? {} : { version: probed.version }),
  ...(probed.auth === undefined ? {} : { auth: probed.auth }),
  canAuthenticate: true,
  canLogout: true,
  authMethods: AUTH_METHODS,
  models: probed.models,
  compactsContext: true,
  textGeneration: true,
  configPaths: [".codex/"],
  environment: ["CODEX_", "OPENAI_"],
});

const runtime = Effect.promise(() => import("./runtime.ts"));

export const probe = (settings: CodexSettings, known?: Catalog) =>
  Effect.flatMap(runtime, (loaded) => loaded.probe(settings, known));

export const adapterFor = (
  settings: CodexSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
  models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>,
) =>
  Effect.flatMap(runtime, (loaded) => loaded.adapterFor(settings, onUsageLimits, identity, models));

export const textGenerationFor = (settings: CodexSettings, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.flatMap(runtime, (loaded) => loaded.textGenerationFor(settings, identity));
