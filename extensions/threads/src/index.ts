import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
  ResponseStreamingMode,
  RuntimeMode,
  ThreadEnvMode,
  ServerSettingsError,
  SidebarAutoSettleAfterDays,
  type ThreadId,
  WorktreeSubmodules,
} from "@unblock/orchestration-contracts";
import * as AttachmentUploads from "@unblock/orchestration/host/attachment-uploads";
import * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import type { McpThreadInvocationScope } from "@unblock/orchestration/mcp/McpInvocationContext";
import type * as McpSessionRegistry from "@unblock/orchestration/mcp/McpSessionRegistry";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import * as ThreadSearch from "@unblock/orchestration/orchestration/ThreadSearch";
import * as ThreadCommandExecutor from "@unblock/orchestration/orchestration/ThreadCommandExecutor";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import * as VcsProcess from "@unblock/orchestration/vcs/VcsProcess";
import {
  Command,
  Credentials,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Extensions,
  KernelHome,
  Registry,
  Setting,
  Stream,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as EffectStream from "effect/Stream";

import * as Attachments from "./attachments.ts";
import * as Background from "./background.ts";
import * as Carrying from "./carrying.ts";
import { register } from "./commands.ts";
import * as Delegation from "./delegation.ts";
import * as Environment from "./environment.ts";
import * as Fork from "./fork.ts";
import * as Clone from "./clone.ts";
import * as Composer from "./composer.ts";
import * as Context from "./context.ts";
import * as CreatedLinks from "./created-links.ts";
import * as GitFolders from "./git-folders.ts";
import * as Handoff from "./handoff.ts";
import * as Groups from "./groups.ts";
import * as IssueLinks from "./issue-links.ts";
import * as Placement from "./placement.ts";
import * as PullRequestLinks from "./pull-request-links.ts";
import * as Lifecycle from "./lifecycle.ts";
import * as Media from "./media.ts";
import * as ModelManifestOffer from "./model-manifest-offer.ts";
import * as MoveEnds from "./move-ends.ts";
import * as Notifications from "./notifications.ts";
import * as Origin from "./origin.ts";
import * as Pages from "./pages.ts";
import * as Pickers from "./pickers.ts";
import * as Presets from "./presets.ts";
import * as Projects from "./projects.ts";
import * as Provider from "./provider.ts";
import * as ProviderAuth from "./provider-auth.ts";
import * as ProviderUpdates from "./provider-updates.ts";
import * as Providers from "./providers.ts";
import * as PullRequests from "./pull-requests.ts";
import * as Queue from "./queue.ts";
import * as RemoteTasks from "./remote-tasks.ts";
import * as Secrets from "./secrets.ts";
import * as Search from "./search.ts";
import * as ShellStream from "./shell-stream.ts";
import * as ShownFiles from "./shown-files.ts";
import * as Sidebar from "./sidebar.ts";
import * as SignIns from "./sign-ins.ts";
import * as Snooze from "./snooze.ts";
import * as Storage from "./storage.ts";
import * as Offered from "./offered.ts";
import * as Subagents from "./subagents.ts";
import * as ThreadStream from "./thread-stream.ts";
import * as Unattended from "./unattended.ts";
import { agentCaller, register as offerWorkspaces } from "./workspace-offer.ts";
import { AgentModelSelection, runs } from "./workspaces.ts";
import * as Writing from "./writing.ts";

const SidebarGrouping = Setting.make("threads.sidebarGrouping", {
  title: "Group threads by",
  description: "Organize the desktop sidebar by status or project.",
  sync: true,
  schema: Schema.Literals(["by-status", "by-project"]),
  default: "by-status",
  ui: {
    page: "general",
    sectionKey: "section.sidebar",
    sectionOrder: 10,
    order: 10,
    scopes: ["user"],
    labelKey: "setting.sidebarGrouping.label",
    control: "segmented",
    options: [
      { value: "by-status", labelKey: "setting.sidebarGrouping.option.byStatus" },
      { value: "by-project", labelKey: "setting.sidebarGrouping.option.byProject" },
    ],
  },
});
const ProjectOrder = Setting.make("threads.projectOrder", {
  title: "Project order",
  description: "Sort sidebar projects after pinned projects.",
  sync: true,
  schema: Schema.Literals(["activity", "name"]),
  default: "activity",
  ui: {
    page: "general",
    sectionKey: "section.sidebar",
    sectionOrder: 10,
    order: 20,
    scopes: ["user"],
    labelKey: "setting.projectOrder.label",
    hintKey: "setting.projectOrder.hint",
    control: "select",
    options: [
      { value: "activity", labelKey: "setting.projectOrder.option.activity" },
      { value: "name", labelKey: "setting.projectOrder.option.name" },
    ],
  },
});
const SeparateWorking = Setting.make("threads.separateWorking", {
  title: "Show working threads separately",
  description: "Give running threads their own section when grouped by status.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "general",
    sectionKey: "section.sidebar",
    sectionOrder: 10,
    order: 30,
    scopes: ["user"],
    labelKey: "setting.separateWorking.label",
    hintKey: "setting.separateWorking.hint",
    control: "switch",
  },
});
const DefaultModel = Setting.make("threads.defaultModel", {
  title: "Default model for new threads",
  description: "Desktop drafts use this model unless the project specifies its own.",
  sync: true,
  schema: Schema.NullOr(AgentModelSelection),
  default: null,
  ui: {
    page: "providers",
    sectionKey: "section.newThreads",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "space", "project"],
    labelKey: "setting.defaultModel.label",
    hintKey: "setting.defaultModel.hint",
    searchTitleKey: "setting.defaultModel.searchTitle",
  },
});
const FallbackModel = Setting.make("threads.fallbackModel", {
  title: "Fallback model for new threads",
  description: "Used for new threads when the default model's provider is out of usage.",
  sync: true,
  schema: Schema.NullOr(AgentModelSelection),
  default: null,
  ui: {
    page: "providers",
    sectionKey: "section.newThreads",
    sectionOrder: 10,
    order: 15,
    scopes: ["user", "space", "project"],
    labelKey: "setting.fallbackModel.label",
    hintKey: "setting.fallbackModel.hint",
    searchTitleKey: "setting.fallbackModel.searchTitle",
  },
});
const HiddenModels = Setting.make("threads.hiddenModels", {
  title: "Hidden models",
  description:
    "Models hidden from the model picker, grouped by provider id. Older models start hidden; `+` before one's id shows it.",
  sync: true,
  schema: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  default: {},
  ui: {
    page: "providers",
    scopes: ["user", "space"],
    hidden: true,
  },
});
const DefaultPermissions = Setting.make("threads.defaultPermissions", {
  title: "Permissions for new threads",
  description: "Access mode for new desktop drafts.",
  schema: RuntimeMode,
  default: "full-access",
  ui: {
    page: "threads",
    sectionKey: "section.newThreads",
    sectionOrder: 10,
    order: 20,
    scopes: ["user", "space"],
    labelKey: "setting.defaultPermissions.label",
    hintKey: "setting.defaultPermissions.hint",
    control: "select",
    options: [
      {
        value: "approval-required",
        labelKey: "setting.defaultPermissions.option.approvalRequired",
      },
      { value: "auto-accept-edits", labelKey: "setting.defaultPermissions.option.autoAcceptEdits" },
      { value: "auto", labelKey: "setting.defaultPermissions.option.auto" },
      {
        value: "full-access",
        labelKey: "setting.defaultPermissions.option.fullAccess",
        warning: true,
      },
    ],
  },
});
const DefaultWorkspace = Setting.make("threads.defaultWorkspace", {
  title: "Workspace for new threads",
  description: "Checkout for new desktop drafts unless the project specifies its own.",
  sync: true,
  schema: ThreadEnvMode,
  default: "worktree",
  ui: {
    page: "threads",
    sectionKey: "section.newThreads",
    sectionOrder: 10,
    order: 30,
    scopes: ["user", "space", "project"],
    labelKey: "setting.defaultWorkspace.label",
    hintKey: "setting.defaultWorkspace.hint",
    control: "segmented",
    options: [
      { value: "local", labelKey: "setting.defaultWorkspace.option.local" },
      { value: "worktree", labelKey: "setting.defaultWorkspace.option.worktree" },
    ],
  },
});

const ResponseStreaming = Setting.make("threads.responseStreaming", {
  title: "How an agent's answer streams in",
  description: "By paragraph, or the whole turn at once.",
  sync: true,
  schema: ResponseStreamingMode,
  default: DEFAULT_SERVER_SETTINGS.responseStreamingMode,
  ui: {
    page: "threads",
    sectionKey: "section.conversation",
    sectionOrder: 20,
    order: 10,
    scopes: ["user"],
    labelKey: "setting.responseStreaming.label",
    hintKey: "setting.responseStreaming.hint",
    control: "select",
    options: [
      { value: "paragraph", labelKey: "setting.responseStreaming.option.paragraph" },
      { value: "turn", labelKey: "setting.responseStreaming.option.turn" },
    ],
  },
});

const ContinueAfterRestart = Setting.make("threads.continueAfterRestart", {
  title: "Continue threads after the kernel restarts",
  description: "Runs a restart cut short pick up where they stopped.",
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.continueThreadsAfterServerUpdate,
  ui: {
    page: "threads",
    sectionKey: "section.conversation",
    sectionOrder: 20,
    order: 20,
    scopes: ["user", "machine"],
    labelKey: "setting.continueAfterRestart.label",
    hintKey: "setting.continueAfterRestart.hint",
    control: "switch",
  },
});

const AutoResumeLimitedThreads = Setting.make("threads.autoResumeLimitedThreads", {
  title: "Auto-resume threads when usage resets",
  description: "Automatically continue a thread once its provider's usage window resets.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "threads",
    sectionKey: "section.conversation",
    sectionOrder: 20,
    order: 30,
    scopes: ["user", "space"],
    labelKey: "setting.autoResumeLimitedThreads.label",
    hintKey: "setting.autoResumeLimitedThreads.hint",
    control: "switch",
  },
});

const SnoozeLimitedThreads = Setting.make("threads.snoozeLimitedThreads", {
  title: "Snooze threads when usage limit is reached",
  description: "Automatically snooze a thread until its provider's usage window resets.",
  sync: true,
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.snoozeLimitedThreads,
  ui: {
    page: "threads",
    sectionKey: "section.conversation",
    sectionOrder: 20,
    order: 40,
    scopes: ["user", "space"],
    labelKey: "setting.snoozeLimitedThreads.label",
    hintKey: "setting.snoozeLimitedThreads.hint",
    control: "switch",
  },
});

const Submodules = Setting.make("threads.worktreeSubmodules", {
  title: "Submodules in a thread's worktree",
  description:
    "none leaves them empty; top-level or recursive fetches them from their remotes and writes their URLs into the repository's Git config.",
  sync: true,
  schema: WorktreeSubmodules,
  default: "recursive" as const,
  ui: {
    page: "threads",
    sectionKey: "section.worktrees",
    sectionOrder: 50,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.worktreeSubmodules.label",
    hintKey: "setting.worktreeSubmodules.hint",
    control: "select",
    options: [
      { value: "none", labelKey: "setting.worktreeSubmodules.option.none" },
      { value: "top-level", labelKey: "setting.worktreeSubmodules.option.topLevel" },
      { value: "recursive", labelKey: "setting.worktreeSubmodules.option.recursive" },
    ],
  },
});

const AutoSettleAfterDays = Setting.make("threads.autoSettleAfterDays", {
  title: "Settle threads after days without activity",
  description:
    "From 1 to 90 days; 0 turns it off. A pinned or snoozed thread, one that runs or waits for an answer, and one with threads.setAutoSettle off stay where they are.",
  sync: true,
  schema: Schema.Union([Schema.Literal(0), SidebarAutoSettleAfterDays]),
  default: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7,
  ui: {
    page: "threads",
    sectionKey: "section.lifecycle",
    sectionOrder: 30,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.autoSettleAfterDays.label",
    hintKey: "setting.autoSettleAfterDays.hint",
    control: "select",
    options: [
      { value: 0, labelKey: "setting.autoSettleAfterDays.zero" },
      { value: 1, labelKey: "setting.autoSettleAfterDays.option.1" },
      { value: 3, labelKey: "setting.autoSettleAfterDays.option.3" },
      { value: 7, labelKey: "setting.autoSettleAfterDays.option.7" },
      { value: 14, labelKey: "setting.autoSettleAfterDays.option.14" },
      { value: 30, labelKey: "setting.autoSettleAfterDays.option.30" },
      { value: 90, labelKey: "setting.autoSettleAfterDays.option.90" },
    ],
    allowCustom: "integer",
    min: 0,
    max: 90,
    unit: "days",
    zeroLabelKey: "setting.autoSettleAfterDays.zero",
  },
});

const SettleOnMerge = Setting.make("threads.settleOnMerge", {
  title: "Settle a thread when its pull request merges",
  description:
    "A thread whose pull request merged after it last asked for work settles on its own, unless it is pinned, runs or waits for an answer. One whose pull request was closed without merging settles the same way even with this off, while this or threads.autoSettleAfterDays is on.",
  sync: true,
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleOnMerge,
  ui: {
    page: "threads",
    sectionKey: "section.lifecycle",
    sectionOrder: 30,
    order: 20,
    scopes: ["user", "space"],
    labelKey: "setting.settleOnMerge.label",
    control: "switch",
  },
});

const LinkFolders = Setting.make("threads.linkFolders", {
  title: "Folders linked machines may work in",
  description:
    "Git repositories inside these folders, given as absolute paths, can get threads from a machine linked below full access, each in its own worktree.",
  schema: Schema.Array(
    Schema.String.check(
      Schema.makeFilter((folder) => NodePath.isAbsolute(folder), { expected: "an absolute path" }),
    ),
  ),
  default: [],
  ui: {
    page: "machines",
    sectionKey: "section.linkedMachines",
    sectionOrder: 20,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.linkFolders.label",
    hintKey: "setting.linkFolders.hint",
    control: "string-list",
    emptyLabelKey: "setting.linkFolders.empty",
    countKey: "setting.linkFolders.count",
  },
});

const CloneFolder = Setting.make("threads.cloneFolder", {
  title: "Folder for cloned repositories",
  description:
    "Where threads.clone puts a repository when no folder is given. Empty means your home folder.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "projects",
    sensitive: true,
    sectionKey: "section.newProjects",
    sectionOrder: 40,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.cloneFolder.label",
    hintKey: "setting.cloneFolder.hint",
    placeholderKey: "setting.cloneFolder.placeholder",
    mono: true,
  },
});

const Shell = Stream.make("threads.shell", {
  title: "Threads",
  description:
    "The threads and their status: a snapshot, then each change. The snapshot leaves out older settled threads and counts them per project under olderSettled; threads.olderSettled lists them.",
  input: ShellStream.Input,
  item: OrchestrationV2ShellStreamItem,
  access: "read",
  acceptsLinks: true,
});

const SidebarStream = Stream.make("threads.sidebar", {
  title: "Thread list",
  description:
    "Threads by section and orderKey, their projects and counts of older settled threads per project. Includes the newest 25 settled threads, plus olderSettledLimit more and any settled since settledSince. A snapshot, then each changed row, project or count, including snooze expiry. Resume with after for changes and resumed, or a fresh snapshot if the sequence expired.",
  input: Sidebar.Input,
  item: Sidebar.Item,
  access: "read",
  acceptsLinks: true,
});

const Thread = Stream.make("threads.thread", {
  title: "A thread",
  description:
    "One thread: a snapshot, then its events and text deltas in order. Pass acceptBoundedSnapshot and acceptTextDeltas, as the app does, and acceptLiveText to get an answer's text as it streams, in text deltas marked live that repeat the last sequence sent: apply one only to a streaming record whose text is offset long, and ignore it otherwise. Without it, a streaming answer's text arrives only at its first delivery, at checkpoints up to 30 seconds apart and at its end.",
  input: ThreadStream.Input,
  item: OrchestrationV2ThreadStreamItem,
  access: "read",
  acceptsLinks: true,
});

/** This installation's id, made once and kept in the data folder. */
const machineIn = (folder: string) =>
  Effect.sync(() => {
    const file = NodePath.join(folder, "machine-id");
    if (!NodeFS.existsSync(file)) {
      NodeFS.writeFileSync(file, `machine:${NodeCrypto.randomUUID()}`, { flag: "wx" });
    }
    return EnvironmentId.make(NodeFS.readFileSync(file, "utf8").trim());
  });

/**
 * One credential per provider session, revoked with the session or the
 * extension, for the agent's MCP server and, in its process's environment,
 * for `un` run from its shell. Its caller is read on every request, so a call
 * sees the thread's access mode as it is now.
 */
/** The secret values each live credential's agent was given, so no event the agent sends keeps one. */
const makeSecrets = () => {
  const byToken = new Map<string, ReadonlyArray<string>>();
  let all: ReadonlyArray<string> = [];
  const changed = () => {
    all = [...new Set([...byToken.values()].flat())];
  };
  return {
    current: () => all,
    set: (token: string, values: ReadonlyArray<string>) => {
      byToken.set(token, values);
      changed();
    },
    drop: (token: string) => {
      if (byToken.delete(token)) changed();
    },
    /** Keeps `secret` out for as long as this kernel runs. */
    hide: (secret: string) => {
      byToken.set(secret, [secret]);
      changed();
    },
    keepOut: (secret: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          byToken.set(secret, [secret]);
          changed();
        }),
        () =>
          Effect.sync(() => {
            if (byToken.delete(secret)) changed();
          }),
      ),
  };
};

const mcpCredentials = (
  credentials: Credentials.Credentials["Service"],
  scope: Scope.Scope,
  machine: EnvironmentId,
  registry: Registry["Service"],
  secrets: ReturnType<typeof makeSecrets>,
  home: string,
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const issued = new Map<
      string,
      { readonly scope: McpThreadInvocationScope; readonly revoke: Effect.Effect<void> }
    >();
    const callerOf = agentCaller(projections, machine);
    const folderOf = (threadId: ThreadId) =>
      Effect.flatMap(projections.getThread(threadId), (thread) =>
        thread.worktreePath !== null
          ? Effect.succeed(thread.worktreePath)
          : Effect.map(projects.getShell(thread.projectId), (project) =>
              Option.getOrUndefined(Option.map(project, (each) => each.workspaceRoot)),
            ),
      );
    const none: Environment.Given = { variables: {}, secrets: [] };
    const variablesOf = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const folder = yield* folderOf(threadId);
        if (folder === undefined) return none;
        const contributions = yield* ExtensionPoint.contributions(Environment.point).pipe(
          Effect.provideService(Registry, registry),
        );
        if (contributions.length === 0) return none;
        const agents = yield* ExtensionPoint.descriptors(Provider.point).pipe(
          Effect.provideService(Registry, registry),
        );
        return yield* Environment.variablesFor(
          contributions,
          agents.flatMap(({ descriptor }) => descriptor.environment ?? []),
          { folder, caller: yield* callerOf(threadId) },
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "Could not read a thread's folder for its agent's variables",
            cause,
          ).pipe(Effect.as(none)),
        ),
      );
    const environmentOf = (
      threadId: ThreadId,
      credential: { readonly token: string; readonly socket: string },
    ) =>
      Effect.map(variablesOf(threadId), (given) => {
        secrets.set(credential.token, [credential.token, ...given.secrets]);
        let canonicalHome = NodePath.resolve(home);
        try {
          canonicalHome = NodeFS.realpathSync(home);
        } catch {}
        return {
          ...given.variables,
          [THREAD_CREDENTIAL_ENV]: credential.token,
          [THREAD_SOCKET_ENV]: credential.socket,
          [THREAD_HOME_ENV]: canonicalHome,
        };
      });
    const revokeWhere = (matches: (scope: McpThreadInvocationScope) => boolean) =>
      Effect.forEach(
        [...issued].filter(([, entry]) => matches(entry.scope)),
        ([token, entry]) => {
          issued.delete(token);
          secrets.drop(token);
          return entry.revoke;
        },
        { discard: true },
      );
    return {
      issue: ({ threadId, providerInstanceId, capabilities, subagent }) =>
        Effect.gen(function* () {
          const credential = yield* credentials
            .issue(callerOf(threadId))
            .pipe(Scope.provide(scope), Effect.orDie);
          const providerSessionId = `mcp:${threadId}:${NodeCrypto.randomUUID()}`;
          const agentDeviceEnvironment = yield* environmentOf(threadId, credential);
          issued.set(credential.token, {
            revoke: credential.revoke,
            scope: {
              capabilities: capabilities ?? new Set(),
              issuedAt: Date.now(),
              requestNamespace: providerSessionId,
              thread: {
                threadId,
                providerSessionId,
                providerInstanceId,
                ...(subagent === undefined ? {} : { subagent }),
              },
            },
          });
          return {
            config: {
              environmentId: machine,
              threadId,
              providerSessionId,
              providerInstanceId,
              endpoint: credential.url,
              authorizationHeader: `Bearer ${credential.token}`,
              agentDeviceEnvironment,
              browserToolsAvailable: false,
              readOnlyTools: yield* Command.readOnlyTools.pipe(
                Effect.provideService(Registry, registry),
              ),
            },
          };
        }),
      resolve: (token) => Effect.sync(() => issued.get(token)?.scope),
      agentEnvironment: ({ threadId, agentDeviceEnvironment }) => {
        const token = agentDeviceEnvironment?.[THREAD_CREDENTIAL_ENV];
        const socket = agentDeviceEnvironment?.[THREAD_SOCKET_ENV];
        return token === undefined || socket === undefined || !issued.has(token)
          ? Effect.succeed(agentDeviceEnvironment)
          : environmentOf(threadId, { token, socket });
      },
      revokeProviderSession: (providerSessionId) =>
        revokeWhere((entry) => entry.thread.providerSessionId === providerSessionId),
      revokeThread: (threadId) => revokeWhere((entry) => entry.thread.threadId === threadId),
      revokeAll: revokeWhere(() => true),
    } satisfies McpSessionRegistry.McpCredentials;
  });

/** Agents hear about devices only while the extension that has them runs. */
const devicesFor = (commands: ReadonlyArray<{ readonly descriptor: { readonly id: string } }>) => {
  const there = commands.some(({ descriptor }) => descriptor.id === "device.open");
  return { enableDeviceSupport: there, enableAgentDeviceAccess: there };
};

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "threads",
      titleKey: "page.threads.title",
      icon: "comment",
      navGroupKey: "navGroup.workspace",
      order: 100,
      scopes: ["user", "space", "project"],
    });
    yield* Setting.declarePage({
      id: "providers",
      view: "threads.settings.providers",
      titleKey: "page.providers.title",
      icon: "circuitry",
      navGroupKey: "navGroup.workspace",
      order: 25,
      scopes: ["user", "space", "machine"],
    });
    yield* Setting.declareSection({
      id: "threads.writer",
      page: "providers",
      titleKey: "section.textGeneration",
      sectionOrder: 20,
      order: 10,
      scopes: ["user", "space"],
      view: "threads.settings.writer",
      settings: ["threads.writer"],
      searchTerms: [
        {
          titleKey: "setting.writer.searchTitle",
          keywords: ["writer", "commit", "pull request", "branch", "text generation", "model"],
        },
      ],
    });
    yield* Setting.declareSection(Snooze.SnoozeSection);
    yield* Setting.declare(Snooze.SnoozePresets);
    yield* Setting.declare(SidebarGrouping);
    yield* Setting.declare(ProjectOrder);
    yield* Setting.declare(SeparateWorking);
    yield* Setting.declare(DefaultModel);
    yield* Setting.declare(FallbackModel);
    yield* Setting.declare(HiddenModels);
    yield* Setting.declare(Presets.ModelPresetsSetting);
    yield* Setting.declare(Presets.ModelOrderSetting);
    yield* Setting.declare(DefaultPermissions);
    yield* Setting.declare(DefaultWorkspace);
    yield* Setting.declare(ResponseStreaming);
    yield* Setting.declare(ContinueAfterRestart);
    yield* Setting.declare(AutoResumeLimitedThreads);
    yield* Setting.declare(SnoozeLimitedThreads);
    yield* Setting.declare(Submodules);
    yield* Setting.declare(AutoSettleAfterDays);
    yield* Setting.declare(SettleOnMerge);
    yield* Setting.declare(LinkFolders);
    yield* Setting.declare(CloneFolder);
    yield* Setting.declare(Writing.WriterSetting);
    yield* Notifications.declareSettings;
    yield* ProviderUpdates.declareSettings;
    const settings = yield* Setting.Settings;
    const registry = yield* Registry;
    const { path: folder } = yield* DataDirectory;
    const { path: kernelHome } = yield* KernelHome;
    const credentials = yield* Credentials.Credentials;
    const scope = yield* Effect.scope;
    yield* ModelManifestOffer.register(folder);
    const agents = yield* Providers.make;
    const machine = yield* machineIn(folder);
    const secrets = makeSecrets();
    const { started } = yield* Extensions.Extensions;

    const runtime = OrchestrationRuntime.layer({
      baseDir: folder,
      kernelHome,
      cwd: folder,
      environmentId: machine,
      heldBy: ({ id, workflowRun }) =>
        workflowRun === undefined
          ? Effect.succeed(undefined)
          : MoveEnds.loaded(
              ExtensionPoint.contributions(runs).pipe(Effect.provideService(Registry, registry)),
              started,
              workflowRun.workflow,
            ).pipe(
              Effect.flatMap(
                (owner) => owner?.heldBy?.(workflowRun.runId, id) ?? Effect.succeed(undefined),
              ),
            ),
      adapters: agents.keepInSync.pipe(Effect.provideService(Registry, registry), Effect.as([])),
      settings: Effect.all({
        responseStreamingMode: Setting.get(ResponseStreaming),
        continueThreadsAfterServerUpdate: Setting.get(ContinueAfterRestart),
        autoResumeLimitedThreads: Setting.get(AutoResumeLimitedThreads),
        snoozeLimitedThreads: Setting.get(SnoozeLimitedThreads),
        fallbackModelSelection: Setting.get(FallbackModel),
        worktreeSubmodules: Setting.get(Submodules).pipe(
          Effect.orElseSucceed(() => "recursive" as const),
        ),
        autoSettleAfterDays: Setting.get(AutoSettleAfterDays),
        settleOnMerge: Setting.get(SettleOnMerge),
        commands: ExtensionPoint.descriptors(Command.point).pipe(
          Effect.provideService(Registry, registry),
        ),
      }).pipe(
        Effect.map(({ autoSettleAfterDays, settleOnMerge, commands, ...chosen }) => ({
          ...DEFAULT_SERVER_SETTINGS,
          ...chosen,
          ...devicesFor(commands),
          sidebarAutoSettleAfterDays: autoSettleAfterDays === 0 ? null : autoSettleAfterDays,
          sidebarAutoSettleOnMerge: settleOnMerge,
          threadGroupsEnabled: true,
        })),
        Effect.provideService(Setting.Settings, settings),
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({ settingsPath: "threads", operation: "normalize", cause }),
        ),
      ),
      settingsChanged: EffectStream.unwrap(Setting.changes()).pipe(
        EffectStream.filter(
          ({ item }) =>
            item._tag === "Changed" &&
            (item.setting.id === AutoSettleAfterDays.id ||
              item.setting.id === SettleOnMerge.id ||
              item.setting.id === AutoResumeLimitedThreads.id ||
              item.setting.id === SnoozeLimitedThreads.id ||
              item.setting.id === FallbackModel.id),
        ),
        EffectStream.map(() => undefined),
        EffectStream.orDie,
        EffectStream.provideService(Setting.Settings, settings),
      ),
      pullRequests: PullRequests.layer(registry),
      secrets: secrets.current,
      mcp: mcpCredentials(credentials, scope, machine, registry, secrets, kernelHome),
    });
    const services = yield* Layer.build(
      Layer.mergeAll(
        OrchestrationEventStore.layer,
        ProjectStore.layer,
        ProjectionStore.layer,
        ThreadSearch.layer,
        AttachmentUploads.layer,
        VcsProcess.layer,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(runtime)),
    );

    const linkFolders = Setting.get(LinkFolders).pipe(
      Effect.provideService(Setting.Settings, settings),
      Effect.orElseSucceed(() => []),
    );
    const isListedProject = Projects.listedBeside(folder);
    const moves = yield* Handoff.moves({ folder, environmentId: machine }).pipe(
      Effect.provideContext(services),
    );
    const isPrivate = GitFolders.privateIn(kernelHome, NodePath.join(folder, "worktrees"));
    const groups = yield* Groups.membership.pipe(Effect.provideContext(services));
    const starts = yield* Origin.starts;
    const unattended = yield* Unattended.marks;
    yield* Origin.register(starts).pipe(Effect.provideContext(services));
    const drive = yield* register(
      agents,
      linkFolders,
      moves,
      machine,
      groups,
      starts,
      unattended,
      isPrivate,
    ).pipe(Effect.provideContext(services));
    yield* Lifecycle.register(drive);
    yield* IssueLinks.register(drive).pipe(Effect.provideContext(services));
    yield* Groups.register(drive, groups);
    yield* PullRequestLinks.register(drive).pipe(Effect.provideContext(services));
    yield* CreatedLinks.register(drive).pipe(Effect.provideContext(services));
    yield* Attachments.register.pipe(Effect.provideContext(services));
    yield* Composer.register(drive, agents.list).pipe(Effect.provideContext(services));
    yield* Pickers.register(drive, linkFolders, isListedProject).pipe(
      Effect.provideContext(services),
    );
    yield* Presets.register;
    yield* Queue.register(drive).pipe(Effect.provideContext(services));
    yield* Search.register(drive).pipe(Effect.provideContext(services));
    const placement = yield* Placement.register(drive).pipe(Effect.provideContext(services));
    const remoteTasks = yield* RemoteTasks.register.pipe(Effect.provideContext(services));
    const tasks = yield* Delegation.register(drive, placement, remoteTasks).pipe(
      Effect.provideContext(services),
    );
    yield* Subagents.register(drive).pipe(Effect.provideContext(services));
    yield* Background.register(drive, tasks).pipe(Effect.provideContext(services));
    yield* Fork.register(drive).pipe(Effect.provideContext(services));
    yield* Secrets.register(drive, { folder, hide: secrets.hide }).pipe(
      Effect.provideContext(services),
    );
    const folders = yield* GitFolders.register(isPrivate).pipe(Effect.provideContext(services));
    yield* Media.register(drive, folders).pipe(Effect.provideContext(services));
    yield* Context.register(drive, agents.contextBy).pipe(Effect.provideContext(services));
    yield* ShownFiles.register(drive, folders).pipe(Effect.provideContext(services));
    yield* Pages.register(drive).pipe(Effect.provideContext(services));
    yield* Offered.register(folders, agents.offeredBy).pipe(Effect.provideContext(services));
    yield* offerWorkspaces(machine, secrets.keepOut, agents.signIn).pipe(
      Effect.provideContext(services),
    );
    yield* Projects.register(folders, isListedProject).pipe(Effect.provideContext(services));
    yield* Handoff.register({
      drive,
      agents,
      linkFolders,
      submodules: Setting.get(Submodules).pipe(
        Effect.provideService(Setting.Settings, settings),
        Effect.orElseSucceed(() => "recursive" as const),
      ),
      folder,
    }).pipe(Effect.provideContext(services));
    const moveEnds = yield* MoveEnds.register({
      folder: NodePath.join(folder, "chat-moves"),
      environmentId: machine,
    }).pipe(Effect.provideContext(services));
    yield* Carrying.register(moveEnds);
    yield* Clone.register({
      cloneFolder: Setting.get(CloneFolder).pipe(
        Effect.provideService(Setting.Settings, settings),
        Effect.orElseSucceed(() => ""),
      ),
    }).pipe(Effect.provideContext(services));
    yield* Storage.register.pipe(Effect.provideContext(services));
    yield* ProviderAuth.register(agents);
    yield* ProviderUpdates.register(agents, folder).pipe(Effect.provideContext(services));
    yield* SignIns.register(agents, folder);
    yield* Writing.register(agents.list, folder).pipe(Effect.provideContext(services));
    yield* ShellStream.register.pipe(Effect.provideContext(services));
    yield* Stream.handle(Shell, (input, { after, caller }) =>
      ShellStream.subscribe(input, after, caller),
    ).pipe(Effect.provideContext(services));
    const sidebarJournal = yield* Sidebar.makeJournal;
    yield* Stream.handle(SidebarStream, (input, { after, caller }) =>
      ShellStream.sidebar(machine, sidebarJournal, input, after, caller),
    ).pipe(Effect.provideContext(services));
    yield* Stream.handle(Thread, (input, { after, caller }) =>
      ThreadStream.subscribe(input, after, caller),
    ).pipe(Effect.provideContext(services));
    yield* Stream.handle(Notifications.NotificationsStream, (_, { caller }) =>
      Notifications.subscribe(machine, settings, caller),
    ).pipe(Effect.provideContext(services));
  }),
});
