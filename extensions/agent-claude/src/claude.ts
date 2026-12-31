import type * as Provider from "@unblock/extension-threads/provider";
import {
  ClaudeSettings,
  defaultInstanceIdForDriver,
  type OrchestrationV2ProviderCapabilities,
  type ProviderAuthMethod,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderAuth,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import type { ClaudeScopedLimitNames } from "@unblock/orchestration/provider/claudeUsageLimits";
import * as Ref from "effect/Ref";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  resolveClaudeModelCatalog,
  resolveClaudeModelsForVersion,
} from "@unblock/orchestration/provider/ClaudeModelCatalog";
import {
  type ModelManifestData,
  resolveProviderCatalog,
} from "@unblock/orchestration/provider/ModelManifest";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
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
  readonly installed?: boolean;
  readonly auth?: ServerProviderAuth;
  /** Reads the subscription limits through a session of its own, which takes far longer than the rest. */
  readonly readUsageLimits?: (
    scopedLimitNames: Ref.Ref<ClaudeScopedLimitNames>,
  ) => Effect.Effect<ServerProviderUsageLimits | undefined, never, Path.Path>;
  readonly reason?: string;
}

const DRIVER = ProviderDriverKind.make("claudeAgent");
const INSTANCE = defaultInstanceIdForDriver(DRIVER);

export const catalogIn = (manifest: ModelManifestData) =>
  resolveClaudeModelCatalog(resolveProviderCatalog(manifest, DRIVER) ?? undefined);

/** ClaudeAdapter's capabilities, kept here so offering Claude does not load the adapter. */
const capabilities: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    activeSteeringDuringCompaction: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
    supportsBackgroundWait: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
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
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
};

export interface Identity {
  readonly id: ProviderInstanceId;
  readonly name: string;
  readonly accentColor?: string;
  readonly signIn?: Provider.SignInFolder;
}

export const DEFAULT_IDENTITY: Identity = {
  id: INSTANCE,
  name: "Claude Code",
};

export const AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "Use a Claude Pro, Max, Team, or Enterprise plan.",
    type: "agent",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "Use API usage billing from an Anthropic Console account.",
    type: "agent",
  },
  {
    id: "sso",
    name: "Single sign-on",
    description: "Use your organization's SSO.",
    type: "agent",
  },
];

export const descriptorFor = (
  probed: Probed,
  identity: Identity = DEFAULT_IDENTITY,
  catalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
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
  models: resolveClaudeModelsForVersion(catalog, probed.version),
  compactsContext: true,
  textGeneration: true,
  textFromCode: true,
  configPaths: [".claude/", ".mcp.json"],
  environment: ["CLAUDE_", "ANTHROPIC_", "MCP_CONNECTION_NONBLOCKING"],
});

const runtime = Effect.promise(() => import("./runtime.ts"));

export const probe = (settings: ClaudeSettings) =>
  Effect.promise(() => import("./probe.ts")).pipe(
    Effect.flatMap((loaded) => loaded.probe(settings)),
    Effect.map((result): Probed => result),
  );

export const adapterFor = (
  settings: ClaudeSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
  scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
  modelCatalog?: Effect.Effect<ClaudeModelCatalog>,
  mcpOnFirstUse?: Effect.Effect<boolean>,
) =>
  Effect.flatMap(runtime, (loaded) =>
    loaded.adapterFor(
      settings,
      onUsageLimits,
      identity,
      scopedLimitNames,
      modelCatalog,
      mcpOnFirstUse,
    ),
  );

export const textGenerationFor = (
  settings: ClaudeSettings,
  identity: Identity = DEFAULT_IDENTITY,
  modelCatalog?: Effect.Effect<ClaudeModelCatalog>,
) =>
  Effect.flatMap(runtime, (loaded) => loaded.textGenerationFor(settings, identity, modelCatalog));
