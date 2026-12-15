import type * as Provider from "@unblock/extension-threads/provider";
import {
  ClaudeSettings,
  defaultInstanceIdForDriver,
  type OrchestrationV2ProviderCapabilities,
  ProviderDriverKind,
  type ServerProviderAuth,
} from "@unblock/orchestration-contracts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeModelsForVersion,
} from "@unblock/orchestration/provider/ClaudeModelCatalog";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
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
  readonly reason?: string;
}

const DRIVER = ProviderDriverKind.make("claudeAgent");
const INSTANCE = defaultInstanceIdForDriver(DRIVER);

/** ClaudeAdapterV2's capabilities, kept here so offering Claude does not load the adapter. */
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

export const descriptorFor = (probed: Probed): Provider.Descriptor => ({
  id: INSTANCE,
  name: "Claude Code",
  driver: DRIVER,
  capabilities,
  available: probed.reason === undefined,
  ...(probed.reason === undefined ? {} : { reason: probed.reason }),
  ...(probed.installed === undefined ? {} : { installed: probed.installed }),
  ...(probed.version === null ? {} : { version: probed.version }),
  ...(probed.auth === undefined ? {} : { auth: probed.auth }),
  models: resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, probed.version),
  textGeneration: true,
  textFromCode: true,
  configPaths: [".claude/", ".mcp.json"],
  environment: ["CLAUDE_", "ANTHROPIC_", "MCP_CONNECTION_NONBLOCKING"],
});

const runtime = Effect.promise(() => import("./runtime.ts"));

export const probe = (settings: ClaudeSettings) =>
  Effect.flatMap(runtime, (loaded) => loaded.probe(settings));

export const adapterFor = (
  settings: ClaudeSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
) => Effect.flatMap(runtime, (loaded) => loaded.adapterFor(settings, onUsageLimits));

export const textGenerationFor = (settings: ClaudeSettings) =>
  Effect.flatMap(runtime, (loaded) => loaded.textGenerationFor(settings));
