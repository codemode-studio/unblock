// Composes the ported orchestration services and their stand-ins into one layer for a host.
// Follows the order of T3 Code's apps/server/src/orchestration-v2/runtimeLayer.ts, recorded as a stand-in source in port.json.

import {
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type RuntimeMode,
  type ServerSettings as ServerSettingsValue,
  type ServerSettingsError,
  TextGenerationError,
  type ThreadId,
} from "@unblock/orchestration-contracts";
import * as IdAllocator from "@unblock/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@unblock/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@unblock/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@unblock/provider-core/server/ProviderEventLoggers";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as BackgroundCompactionService from "../orchestration/BackgroundCompactionService.ts";
import * as CheckpointCaptureService from "../orchestration/CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "../orchestration/CheckpointRollbackService.ts";
import * as CheckpointService from "../orchestration/CheckpointService.ts";
import * as CommandOutputHub from "../orchestration/CommandOutputHub.ts";
import * as CommandPolicy from "../orchestration/CommandPolicy.ts";
import * as CommandReceiptStore from "../orchestration/CommandReceiptStore.ts";
import * as ContextHandoffService from "../orchestration/ContextHandoffService.ts";
import * as EffectOutbox from "../orchestration/EffectOutbox.ts";
import * as DelegateLaunches from "../orchestration/DelegateLaunches.ts";
import * as DelegatedTaskQuestionReactor from "../orchestration/DelegatedTaskQuestionReactor.ts";
import * as EffectWorker from "../orchestration/EffectWorker.ts";
import * as EventSink from "../orchestration/EventSink.ts";
import * as EventStore from "../orchestration/EventStore.ts";
import * as Orchestrator from "../orchestration/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration/PendingSettleScripts.ts";
import * as ProjectionMaintenance from "../orchestration/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import * as ProjectStore from "../orchestration/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../orchestration/ProviderEventIngestor.ts";
import * as ProviderRuntimeRecoveryService from "../orchestration/ProviderRuntimeRecoveryService.ts";
import * as AgentPullRequestEnds from "../orchestration/AgentPullRequestEnds.ts";
import * as ProviderSessionManager from "../orchestration/ProviderSessionManager.ts";
import * as ProviderContinuationService from "../orchestration/ProviderContinuationService.ts";
import * as ProviderSwitchService from "../orchestration/ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../orchestration/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../orchestration/ProviderTurnStartService.ts";
import * as RunExecutionService from "../orchestration/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration/RunFinalizationService.ts";
import * as RuntimePolicy from "../orchestration/RuntimePolicy.ts";
import * as RuntimeRequestService from "../orchestration/RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../orchestration/ThreadCommandExecutor.ts";
import * as ThreadForkService from "../orchestration/ThreadForkService.ts";
import * as ThreadImportService from "../orchestration/ThreadImportService.ts";
import * as LegacyV1ThreadImporter from "../orchestration/legacy/LegacyV1ThreadImporter.ts";
import * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import * as ThreadSettlementService from "../orchestration/ThreadSettlementService.ts";
import * as ThreadTitleRegenerationService from "../orchestration/ThreadTitleRegenerationService.ts";
import * as ThreadViewers from "../orchestration/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration/TurnItemPositionStore.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SecretValues from "./secret-values.ts";
import * as PullRequestHost from "./pull-request-host.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as PullRequestSyncReactor from "../orchestration/PullRequestSyncReactor.ts";
import * as PullRequestWatchReactor from "../orchestration/PullRequestWatchReactor.ts";
import * as ThreadPullRequestService from "../orchestration/ThreadPullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as AttachmentCleanup from "./attachment-cleanup.ts";
import * as AssistantTextHub from "./assistant-text-hub.ts";
import * as HeadlessBrowser from "./headless-browser.ts";
import * as HeldThreads from "./held-threads.ts";
import * as RepositoryClones from "./repository-clones.ts";
import type { TextWriter } from "./text-writer.ts";
import * as ThreadWorkspaces from "./thread-workspaces.ts";
import * as UsageLimitRecoveryWorker from "./usage-limit-recovery-worker.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "../vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ThreadWorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export type AdapterHost =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | IdAllocator.IdAllocatorV2
  | McpGateway.McpGateway
  | McpProviderSessions.McpProviderSessions
  | ProviderInstallationGate.ProviderInstallationGate
  | ProviderEventLoggers.ProviderEventLoggers
  | PortScanner.PortDiscovery
  | ServerConfig.ServerConfig
  | Scope.Scope;

type Adapter = ProviderAdapter.ProviderAdapter["Service"];
type SessionRuntime = ProviderAdapter.ProviderAdapterSessionRuntime;
type RuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy;

export type { TextWriter, TitleInput } from "./text-writer.ts";

/** The writers of the agents offered now, by their instance id, in the order they were offered. */
export class Writers extends Context.Service<
  Writers,
  { readonly get: (instanceId: ProviderInstanceId) => TextWriter | undefined }
>()("un/orchestration/host/Writers") {}

/** The adapters threads can run, which a host may add to and take from while the runtime runs. */
export class Adapters extends Context.Service<
  Adapters,
  {
    /**
     * Offers the adapter to threads until the scope closes. A thread in an
     * access mode the adapter does not support runs as approval-required.
     */
    readonly add: (
      adapter: Adapter,
      options?: {
        readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode> | undefined;
        /** How the agent writes short text, such as a thread's title, when it can. */
        readonly textGeneration?: TextWriter | undefined;
      },
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("un/orchestration/host/Adapters") {}

export interface OrchestrationRuntimeOptions<E> {
  readonly baseDir: string;
  /** The kernel's home, whose spaces share one downloaded browser. */
  readonly kernelHome: string;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  /** Runs while the runtime starts, before it recovers runs; returns adapters to keep for its lifetime. */
  readonly adapters: Effect.Effect<ReadonlyArray<Adapter>, E, AdapterHost | Adapters>;
  readonly settings: Effect.Effect<ServerSettingsValue, ServerSettingsError>;
  /** Why nothing may start in a thread now; without it every thread may run. */
  readonly heldBy?: HeldThreads.HeldBy;
  /** Emits when the settings may have changed, so what reads them can act without a restart. */
  readonly settingsChanged?: Stream.Stream<void>;
  /** How threads' pull requests are found and read; without it no thread has one. */
  readonly pullRequests?: Layer.Layer<PullRequestHost.PullRequestHost>;
  /** Built once while the runtime starts: how each provider session gets its MCP credential. */
  /** The values no stored or streamed event may hold, as they are now; each is replaced by a placeholder. */
  readonly secrets?: () => ReadonlyArray<string>;
  readonly mcp: Effect.Effect<
    McpSessionRegistry.McpCredentials,
    never,
    ProjectionStore.ProjectionStoreV2 | ProjectStore.ProjectStoreV2
  >;
}

const noLegacyThreads = LegacyV1ThreadImporter.LegacyV1ThreadImporter.of({
  pendingThreadCount: Effect.succeed(0),
  reconcileShells: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
  ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
  importPendingTranscripts: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
});

const TEXT_GENERATION_TIMEOUT = "30 seconds";
/** Agents register after the kernel answers, once each has checked for its program. */
const AGENT_ARRIVAL_TIMEOUT = "30 seconds";

const makeAdapters = Effect.sync(() => {
  const live = new Map<ProviderInstanceId, Adapter>();
  const left = new Map<ProviderInstanceId, ProviderDriverKind>();
  const modes = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode> | undefined>();
  const writers = new Map<ProviderInstanceId, TextWriter>();
  const awaited = new Map<ProviderInstanceId, Deferred.Deferred<void>>();
  const arrival = (instanceId: ProviderInstanceId) =>
    Effect.suspend(() => {
      if (live.has(instanceId)) return Effect.void;
      const waiting = awaited.get(instanceId) ?? Deferred.makeUnsafe<void>();
      awaited.set(instanceId, waiting);
      return Deferred.await(waiting);
    });
  const adapters = Adapters.of({
    add: (adapter, options) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          live.set(adapter.instanceId, adapter);
          modes.set(adapter.instanceId, options?.supportedRuntimeModes);
          writers.delete(adapter.instanceId);
          if (options?.textGeneration !== undefined) {
            writers.set(adapter.instanceId, options.textGeneration);
          }
          left.delete(adapter.instanceId);
          const waiting = awaited.get(adapter.instanceId);
          awaited.delete(adapter.instanceId);
          return waiting;
        }).pipe(
          Effect.tap((waiting) =>
            waiting === undefined ? Effect.void : Deferred.succeed(waiting, undefined),
          ),
          Effect.asVoid,
        ),
        () =>
          Effect.sync(() => {
            if (live.get(adapter.instanceId) !== adapter) return;
            live.delete(adapter.instanceId);
            writers.delete(adapter.instanceId);
            left.set(adapter.instanceId, adapter.driver);
          }),
      ),
  });
  const textGeneration = TextGeneration.TextGeneration.of({
    generateThreadTitle: (input) =>
      Effect.suspend(() => {
        const own = writers.get(input.modelSelection.instanceId);
        const writer = own ?? writers.values().next().value;
        const { modelSelection: _thread, ...withoutModel } = input;
        return writer === undefined
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail: "No available agent can write a title.",
              }),
            )
          : writer.generateThreadTitle(withoutModel).pipe(
              Effect.timeoutOrElse({
                duration: TEXT_GENERATION_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    new TextGenerationError({
                      operation: "generateThreadTitle",
                      detail: `The agent did not write a title within ${TEXT_GENERATION_TIMEOUT}.`,
                    }),
                  ),
              }),
            );
      }),
  });
  const registry = ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
    get: (instanceId) => {
      const adapter = live.get(instanceId);
      return adapter === undefined
        ? Effect.fail(
            new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
          )
        : Effect.succeed(adapter);
    },
    list: () => Effect.sync(() => [...live.keys()]),
  });
  const hostSettings = (settings: ServerSettingsValue): ServerSettingsValue => ({
    ...settings,
    promptSuggestionsEnabled: false,
    providerInstances: {
      ...settings.providerInstances,
      ...Object.fromEntries([
        ...[...left].map(([instanceId, driver]) => [
          instanceId,
          { ...settings.providerInstances[instanceId], driver, enabled: false },
        ]),
        ...[...live.values()].map((adapter) => [
          adapter.instanceId,
          {
            ...settings.providerInstances[adapter.instanceId],
            driver: adapter.driver,
            enabled: true,
          },
        ]),
      ]),
    },
  });
  const supportedRuntimeModes = (instanceId: ProviderInstanceId) => modes.get(instanceId);
  const written = Writers.of({ get: (instanceId) => writers.get(instanceId) });
  return {
    adapters,
    arrival,
    registry,
    hostSettings,
    supportedRuntimeModes,
    textGeneration,
    written,
  };
});

/**
 * Every member of a session, sorted by whether a call to it carries the folder the agent starts
 * in. A member upstream adds fails typecheck here until it is sorted.
 */
const sessionMembers = {
  instanceId: "kept",
  driver: "kept",
  providerSessionId: "kept",
  providerSession: "kept",
  canResumeAfterRestart: "kept",
  endRestartLoad: "kept",
  retryRestartLoad: "kept",
  idleTimeoutMs: "kept",
  events: "kept",
  subscribeEvents: "kept",
  hasPendingBackgroundWork: "kept",
  hasPendingBackgroundWorkForThread: "kept",
  backgroundTasksEndWithProcess: "kept",
  holdsSkillHooks: "kept",
  hasRunningDetachedCommand: "kept",
  backgroundTaskProbeAfterStop: "kept",
  owesBackgroundWake: "kept",
  releaseOnNetworkChange: "kept",
  programReplaced: "kept",
  retireProcess: "kept",
  closeSessionOnStop: "kept",
  subagentOutcome: "kept",
  preparedCompactionBlocked: "kept",
  getModelContextWindow: "moved",
  canReuseContextUsage: "kept",
  nativeTurnKept: "kept",
  normalizeThreadLoadModelSelection: "kept",
  ensureThread: "moved",
  resumeThread: "moved",
  injectHistory: "kept",
  startTurn: "moved",
  resumeTurn: "moved",
  compactThread: "moved",
  steerTurn: "kept",
  applyModelSelection: "kept",
  applyThreadTitle: "kept",
  stopTask: "kept",
  awaitBackgroundTasks: "kept",
  holdsTurnForBackgroundWait: "kept",
  interruptTurn: "kept",
  stopSubagent: "kept",
  unloadThread: "kept",
  respondToRuntimeRequest: "kept",
  readThreadSnapshot: "kept",
  uploadFeedback: "kept",
  mcpApps: "kept",
  mcpSignIn: "kept",
  rollbackThread: "kept",
  forkThread: "moved",
  compactionRequiresUnpinnedHead: "kept",
  prepareCompaction: "kept",
  applyPreparedCompaction: "kept",
  compactionThreshold: "kept",
  discardPreparedCompaction: "kept",
  supportsRestartSteerReceipts: "kept",
  isUsageLoginCurrent: "kept",
  onTurnItemDelivered: "kept",
  prefersMessageReferences: "kept",
  reportsSteerAcceptance: "kept",
  isThreadArchived: "kept",
} as const satisfies { readonly [K in keyof SessionRuntime]-?: "kept" | "moved" };

type MovedMember = {
  readonly [K in keyof typeof sessionMembers]: (typeof sessionMembers)[K] extends "moved"
    ? K
    : never;
}[keyof typeof sessionMembers];

const keepingSecretsOut = (adapter: Adapter, secrets: () => ReadonlyArray<string>): Adapter => {
  const events = <E>(stream: Stream.Stream<ProviderAdapter.ProviderAdapterEvent, E>) =>
    Stream.map(stream, (event) => SecretValues.redact(event, secrets()));
  const session = (runtime: SessionRuntime): SessionRuntime => {
    const { subscribeEvents } = runtime;
    return {
      ...runtime,
      events: events(runtime.events),
      ...(subscribeEvents === undefined
        ? {}
        : {
            subscribeEvents: (accept) =>
              Effect.map(subscribeEvents(accept), (subscription) => ({
                ...subscription,
                events: events(subscription.events),
              })),
          }),
    };
  };
  return { ...adapter, openSession: (input) => Effect.map(adapter.openSession(input), session) };
};

const startingAgentsInTheirFolders = (
  adapter: Adapter,
  workspaces: ThreadWorkspaces.ThreadWorkspaces["Service"],
): Adapter => {
  const session = (runtime: SessionRuntime, sessionThreadId: ThreadId): SessionRuntime => {
    const { resumeTurn, compactThread, getModelContextWindow } = runtime;
    const agentFolders = new Map<string, string>();
    const moved = <I extends { readonly runtimePolicy: RuntimePolicy }>(
      threadIds: ReadonlyArray<ThreadId>,
      input: I,
    ) =>
      Effect.map(workspaces.inAgentFolder(threadIds, input.runtimePolicy), (runtimePolicy) => {
        const { cwd } = input.runtimePolicy;
        if (cwd !== null && runtimePolicy.cwd !== null) agentFolders.set(cwd, runtimePolicy.cwd);
        return { ...input, runtimePolicy };
      });
    const members: Pick<SessionRuntime, MovedMember> = {
      ensureThread: (input) => Effect.flatMap(moved([input.threadId], input), runtime.ensureThread),
      resumeThread: (input) => {
        const { threadId, runtimePolicy } = input;
        return threadId === undefined || runtimePolicy === undefined
          ? runtime.resumeThread(input)
          : Effect.flatMap(moved([threadId], { ...input, runtimePolicy }), runtime.resumeThread);
      },
      startTurn: (input) => Effect.flatMap(moved([input.threadId], input), runtime.startTurn),
      ...(resumeTurn === undefined
        ? {}
        : { resumeTurn: (input) => Effect.flatMap(moved([input.threadId], input), resumeTurn) }),
      ...(compactThread === undefined
        ? {}
        : {
            compactThread: (input) => Effect.flatMap(moved([input.threadId], input), compactThread),
          }),
      ...(getModelContextWindow === undefined
        ? {}
        : {
            getModelContextWindow: (selection, cwd) =>
              getModelContextWindow(
                selection,
                typeof cwd === "string" ? (agentFolders.get(cwd) ?? cwd) : cwd,
              ),
          }),
      forkThread: (input) => {
        const { runtimePolicy } = input;
        return runtimePolicy === undefined
          ? runtime.forkThread(input)
          : Effect.flatMap(
              moved(
                [input.targetThreadId, input.sourceProviderThread.appThreadId ?? sessionThreadId],
                { ...input, runtimePolicy },
              ),
              runtime.forkThread,
            );
      },
    };
    return { ...runtime, ...members };
  };
  return {
    ...adapter,
    openSession: (input) =>
      workspaces.inAgentFolder([input.threadId], input.runtimePolicy).pipe(
        Effect.flatMap((runtimePolicy) => adapter.openSession({ ...input, runtimePolicy })),
        Effect.map((runtime) => session(runtime, input.threadId)),
      ),
  };
};

export class ThreadSettlement extends Context.Service<
  ThreadSettlement,
  Effect.Success<typeof ThreadSettlementService.make>
>()("un/orchestration/host/ThreadSettlement") {}

class LiveAdapters extends Context.Service<LiveAdapters, Effect.Success<typeof makeAdapters>>()(
  "un/orchestration/host/LiveAdapters",
) {}

export const layer = <E>(options: OrchestrationRuntimeOptions<E>) => {
  const layerPlatform = NodeCrypto.layer;
  const layerConfig = ServerConfig.layer(options.cwd, options.baseDir);
  const layerDatabase = Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      return SqlitePersistence.layerFromPath(dbPath);
    }),
  );
  const layerContinuationRequests = ProviderContinuationRequests.layer;
  const layerAdapterHost = Layer.mergeAll(
    layerContinuationRequests,
    IdAllocator.layer,
    McpGateway.layer,
    McpProviderSessions.layer,
    ProviderInstallationGate.layer,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    PortScanner.layer,
    ProviderProcesses.layer,
  );
  const layerLiveAdapters = Layer.effect(
    LiveAdapters,
    Effect.gen(function* () {
      const live = yield* makeAdapters;
      const initial = yield* options.adapters.pipe(Effect.provideService(Adapters, live.adapters));
      yield* Effect.forEach(initial, (adapter) => live.adapters.add(adapter), { discard: true });
      return live;
    }),
  ).pipe(Layer.provide(layerAdapterHost));
  const layerTextGeneration = Layer.effect(
    TextGeneration.TextGeneration,
    Effect.map(LiveAdapters, ({ textGeneration }) => textGeneration),
  ).pipe(Layer.provide(layerLiveAdapters));
  const layerWriters = Layer.effect(
    Writers,
    Effect.map(LiveAdapters, ({ written }) => written),
  ).pipe(Layer.provide(layerLiveAdapters));
  const layerSettings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(LiveAdapters, ({ hostSettings }) => {
      const getSettings = Effect.map(options.settings, hostSettings);
      const changes = (options.settingsChanged ?? Stream.empty).pipe(
        Stream.mapEffect(() => Effect.option(getSettings)),
        Stream.filter(Option.isSome),
        Stream.map((settings) => settings.value),
      );
      return {
        getSettings,
        updateSettings: ServerSettings.refuseUpdate,
        streamChanges: changes,
        subscribeChanges: Effect.succeed(changes),
      };
    }),
  ).pipe(Layer.provide(layerLiveAdapters));

  const layerVcs = Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer).pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provide(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerSettings))),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(Layer.provide(layerVcs));
  const layerPullRequestHost = options.pullRequests ?? PullRequestHost.layerNone;
  const layerGitManager = GitManager.layer.pipe(
    Layer.provide(layerSettings),
    Layer.provide(layerVcs),
    Layer.provide(layerPullRequestHost),
  );
  const layerGitWorkflow = GitWorkflowService.layer.pipe(
    Layer.provide(layerGitManager),
    Layer.provide(layerVcs),
  );
  const layerWorktreeRestore = ThreadWorktreeRestore.layerThreadWorktreeRestore.pipe(
    Layer.provide(layerGitWorkflow),
  );

  const layerEventInfrastructure = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
  );
  const layerCommandReceiptStore = CommandReceiptStore.layerFromApplicationReceipts.pipe(
    Layer.provide(layerEventInfrastructure),
  );
  const layerStores = Layer.mergeAll(
    EventStore.layerFromOrchestrationEventStore.pipe(Layer.provide(layerEventInfrastructure)),
    ProjectionStore.layer,
    ProjectStore.layer,
    layerCommandReceiptStore,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  );
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.merge(layerStores, ThreadViewers.layer)),
  );
  const layerThreadWorkspaces = ThreadWorkspaces.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerGitWorkflow,
        layerVcs,
        layerCheckpointStore,
        layerEventSink,
        IdAllocator.layer,
        ProjectionStore.layer,
      ),
    ),
  );
  const layerRegistry = Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const { registry } = yield* LiveAdapters;
      const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
      const wrapped = new WeakMap<Adapter, Adapter>();
      return ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        ...registry,
        get: (instanceId) =>
          Effect.map(registry.get(instanceId), (adapter) => {
            const known = wrapped.get(adapter);
            if (known !== undefined) return known;
            const inFolders = startingAgentsInTheirFolders(adapter, workspaces);
            const made =
              options.secrets === undefined
                ? inFolders
                : keepingSecretsOut(inFolders, options.secrets);
            wrapped.set(adapter, made);
            return made;
          }),
      });
    }),
  ).pipe(Layer.provide(Layer.merge(layerLiveAdapters, layerThreadWorkspaces)));
  const layerWorkspaceFolders = WorkspaceFolders.layer;
  const layerRuntimePolicy = Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicy.RuntimePolicyV2;
      const { supportedRuntimeModes } = yield* LiveAdapters;
      return RuntimePolicy.RuntimePolicyV2.of({
        resolve: (input) =>
          Effect.map(base.resolve(input), (policy) => ({
            ...policy,
            runtimeMode: RuntimePolicy.providerRuntimeMode(
              policy.runtimeMode,
              supportedRuntimeModes(input.modelSelection.instanceId),
            ),
          })),
      });
    }),
  ).pipe(
    Layer.provide(RuntimePolicy.layerEnforcingCeiling),
    Layer.provide(RuntimePolicy.layerFromProjectStore),
    Layer.provide(AgentSourceControlEnvironment.layerNone),
    Layer.provide(Layer.mergeAll(layerWorkspaceFolders, ProjectStore.layer, layerLiveAdapters)),
  );
  const layerProviderEventIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSink,
        IdAllocator.layer,
        ProjectionStore.layer,
        ThreadCommandExecutor.layer,
        layerVcs,
      ),
    ),
  );
  const layerCheckpointService = CheckpointService.layer.pipe(
    Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFolders)),
  );
  const layerContextHandoffService = ContextHandoffService.layer.pipe(
    Layer.provide(IdAllocator.layer),
  );
  const layerCommandOutputHub = CommandOutputHub.layer.pipe(
    Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
  );
  const layerProviderSessionManager = ProviderSessionManager.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        AgentPullRequestEnds.layer,
        layerCommandOutputHub,
        layerRegistry,
        layerEventSink,
        IdAllocator.layer,
        layerProviderEventIngestor,
        ProjectionStore.layer,
        ProviderInstallationGate.layer,
        ThreadCommandExecutor.layer,
        ThreadViewers.layer,
        McpGateway.layer,
        McpProviderSessions.layer,
        McpSessionRegistry.layer(options.mcp).pipe(
          Layer.provide(Layer.merge(ProjectionStore.layer, ProjectStore.layer)),
        ),
      ),
    ),
  );
  const layerRunExecutionService = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        AssistantTextHub.layer,
        DelegateLaunches.layer,
        ThreadViewers.layer,
        McpAppModelContext.layer,
        PreviewAgentActivity.layer,
        layerCheckpointService,
        layerEventSink,
        IdAllocator.layer,
        layerProviderEventIngestor,
        TurnItemPositionStore.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerProviderTurnStartService = ProviderTurnStartService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        BackgroundCompactionService.layer,
        DelegateLaunches.layer,
        layerContextHandoffService,
        layerEventSink,
        IdAllocator.layer,
        ProjectionStore.layer,
        layerProviderSessionManager,
        ProviderAuthService.layer,
        layerRunExecutionService,
        layerRuntimePolicy,
        TurnItemPositionStore.layer,
        layerWorktreeRestore,
      ),
    ),
  );
  const layerProviderTurnControlService = ProviderTurnControlService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSink,
        McpAppModelContext.layer,
        ProjectionStore.layer,
        layerProviderSessionManager,
      ),
    ),
  );
  const layerRuntimeRequestService = RuntimeRequestService.layer.pipe(
    Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManager)),
  );
  const layerCheckpointRollbackService = CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectStore.layer,
        layerCheckpointService,
        layerEventSink,
        IdAllocator.layer,
        ProjectionStore.layer,
        layerProviderSessionManager,
        ThreadCommandExecutor.layer,
        layerRuntimePolicy,
      ),
    ),
  );
  const layerRunFinalizationService = RunFinalizationService.layer.pipe(
    Layer.provide(
      CheckpointCaptureService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerCheckpointService,
            layerEventSink,
            IdAllocator.layer,
            ProjectionStore.layer,
            ThreadCommandExecutor.layer,
          ),
        ),
      ),
    ),
    Layer.provide(ProjectionStore.layer),
  );
  const layerOrchestrator = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        AssistantTextHub.layer,
        BackgroundCompactionService.layer,
        layerCheckpointService,
        CommandPolicy.layer,
        layerStores,
        layerEventSink,
        layerContextHandoffService,
        IdAllocator.layer,
        TaskFolderStore.layer,
        layerRegistry,
        layerProviderEventIngestor,
        layerRuntimePolicy,
        layerProviderSessionManager,
        ProviderSwitchService.layer.pipe(Layer.provide(layerRegistry)),
        layerRunExecutionService,
        ThreadForkService.layer,
        layerContinuationRequests,
        Layer.succeed(HeldThreads.HeldThreads, options.heldBy),
      ),
    ),
  );
  const layerThreadManagement = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerCommandOutputHub,
        layerCommandReceiptStore,
        layerProviderSessionManager,
        layerWorktreeRestore,
        Layer.succeed(LegacyV1ThreadImporter.LegacyV1ThreadImporter, noLegacyThreads),
      ),
    ),
  );
  const layerExecutor = Layer.effect(
    EffectWorker.OrchestrationEffectExecutorV2,
    Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { arrival } = yield* LiveAdapters;
      const agentOf = (threadId: ThreadId, runId: RunId) =>
        store
          .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.id === runId)?.providerInstanceId));
      return EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect, attempt) => {
          const execute = executor.execute(effect, attempt);
          if (effect.request.type !== "provider-runtime.continue") return execute;
          return agentOf(effect.threadId, effect.request.sourceRunId).pipe(
            Effect.flatMap((agent) => (agent === undefined ? Effect.void : arrival(agent))),
            Effect.timeoutOption(AGENT_ARRIVAL_TIMEOUT),
            Effect.ignore,
            Effect.andThen(execute),
          );
        },
      });
    }),
  ).pipe(
    Layer.provide(
      EffectWorker.layerExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            AttachmentCleanup.layer,
            layerRunFinalizationService,
            layerCheckpointRollbackService,
            layerProviderSessionManager,
            layerProviderTurnControlService,
            layerProviderTurnStartService,
            layerRuntimeRequestService,
            ThreadTitleRegenerationService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(layerThreadManagement, ProjectStore.layer, layerTextGeneration),
              ),
            ),
            layerThreadManagement,
            ProjectionStore.layer,
            ProjectionMaintenance.layer,
          ),
        ),
      ),
    ),
    Layer.provide(Layer.merge(ProjectionStore.layer, layerLiveAdapters)),
  );
  const layerEffectWorker = EffectWorker.layer.pipe(
    Layer.provide(layerExecutor),
    Layer.provide(layerStores),
  );
  const layerContinuationWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerThreadManagement, IdAllocator.layer, layerContinuationRequests),
    ),
  );
  const layerRecovery = ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        DelegateLaunches.layer,
        layerEffectWorker,
        layerStores,
        layerEventSink,
        IdAllocator.layer,
      ),
    ),
  );
  const layerHandoff = Layer.mergeAll(
    HandoffGit.layer.pipe(Layer.provide(layerVcs)),
    ThreadImportService.layer.pipe(
      Layer.provide(Layer.merge(layerEventSink, layerThreadManagement)),
    ),
    RepositoryIdentityResolver.layer,
    ProjectFaviconResolver.layer.pipe(Layer.provide(WorkspacePaths.layer)),
  );
  const layerPullRequestService = PullRequestService.layer.pipe(
    Layer.provide(layerPullRequestHost),
  );
  const layerThreadSettlement = Layer.effect(
    ThreadSettlement,
    Effect.tap(ThreadSettlementService.make, (settlement) => settlement.start()),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerSettings,
        layerGitManager,
        layerPullRequestService,
        RepositoryIdentityResolver.layer,
        TerminalManager.layer,
        ProjectSetupScriptRunner.layer,
        PendingSettleScripts.layer,
      ),
    ),
  );
  const layerThreadPullRequests = Layer.mergeAll(
    Layer.effectDiscard(
      Effect.flatMap(ThreadPullRequestService.make, (service) => service.start()),
    ),
    Layer.effectDiscard(Effect.flatMap(PullRequestSyncReactor.make, (sync) => sync.start())),
    Layer.effectDiscard(Effect.flatMap(PullRequestWatchReactor.make, (watches) => watches.start())),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerGitManager,
        layerPullRequestService,
        layerPullRequestHost,
        RepositoryIdentityResolver.layer,
        BackgroundPolicy.layer,
      ),
    ),
  );
  const layerDelegatedTaskQuestions = Layer.effectDiscard(
    Effect.gen(function* () {
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      yield* reactor.start();
    }),
  ).pipe(
    Layer.provide(DelegatedTaskQuestionReactor.layer),
    Layer.provide(Layer.merge(layerOrchestrator, ProjectionStore.layer)),
  );
  const layerUsageLimitRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerThreadManagement,
        ProjectionStore.layer,
        layerSettings,
      ),
    ),
  );
  const layerServices = Layer.mergeAll(
    AssistantTextHub.layer,
    ProviderInstallationGate.layer,
    layerCommandOutputHub,
    ThreadViewers.layer,
    layerWriters,
    layerThreadWorkspaces,
    layerHandoff,
    RepositoryClones.layer.pipe(
      Layer.provide(Layer.merge(layerThreadWorkspaces, RepositoryIdentityResolver.layer)),
    ),
    CheckpointDiffQuery.layer.pipe(
      Layer.provide(Layer.merge(layerThreadManagement, layerCheckpointStore)),
    ),
    layerOrchestrator,
    layerThreadManagement,
    layerEffectWorker,
    layerEventSink,
    layerProviderSessionManager,
    layerRecovery,
    layerThreadSettlement,
    layerThreadPullRequests,
    layerContinuationWorker,
    layerDelegatedTaskQuestions,
    layerUsageLimitRecovery,
    HtmlRender.layer.pipe(
      Layer.provide(
        Layer.merge(McpProviderSessions.layer, HeadlessBrowser.layer(options.kernelHome)),
      ),
    ),
  );
  const layerStarted = Layer.effectDiscard(
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const assistantText = yield* AssistantTextHub.AssistantTextHub;
      yield* Effect.addFinalizer(() =>
        recovery.prepareForShutdown.pipe(
          Effect.ensuring(
            sessions.shutdown.pipe(
              Effect.andThen(Effect.timeoutOption(assistantText.drained, "10 seconds")),
            ),
          ),
          Effect.andThen(recovery.reconcile("shutdown")),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not settle runs while shutting down", cause),
          ),
        ),
      );
      yield* recovery.recover;
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
    }),
  );

  return Layer.merge(layerStarted, EffectOutbox.layerPruneWorker).pipe(
    Layer.provideMerge(layerServices),
    Layer.provide(layerStores),
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointStore,
        ProviderInstanceRegistry.layer([]),
        ProjectService.layer,
        ProjectSetupScriptRunner.layer,
        layerGitWorkflow,
        TaskFolders.layer,
        ServerEnvironment.layerIdentity(options.environmentId),
        layerSettings,
      ),
    ),
    Layer.provide(ProjectStore.layer),
    Layer.provideMerge(layerDatabase),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerPlatform),
  );
};
