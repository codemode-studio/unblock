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
  ServerSettingsError,
  SidebarAutoSettleAfterDays,
  type ThreadId,
  WorktreeSubmodules,
} from "@unblock/orchestration-contracts";
import * as AttachmentUploads from "@unblock/orchestration/host/attachment-uploads";
import * as OrchestrationRuntime from "@unblock/orchestration/host/OrchestrationRuntime";
import type { McpThreadInvocationScope } from "@unblock/orchestration/mcp/McpInvocationContext";
import type * as McpSessionRegistry from "@unblock/orchestration/mcp/McpSessionRegistry";
import * as ProjectionStore from "@unblock/orchestration/orchestration-v2/ProjectionStore";
import * as ProjectStore from "@unblock/orchestration/orchestration-v2/ProjectStore";
import * as ThreadSearch from "@unblock/orchestration/orchestration-v2/ThreadSearch";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import {
  Command,
  Credentials,
  DataDirectory,
  Extension,
  ExtensionPoint,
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
import { register } from "./commands.ts";
import * as Delegation from "./delegation.ts";
import * as Environment from "./environment.ts";
import * as Fork from "./fork.ts";
import * as Clone from "./clone.ts";
import * as Composer from "./composer.ts";
import * as GitFolders from "./git-folders.ts";
import * as Handoff from "./handoff.ts";
import * as Groups from "./groups.ts";
import * as IssueLinks from "./issue-links.ts";
import * as PullRequestLinks from "./pull-request-links.ts";
import * as Lifecycle from "./lifecycle.ts";
import * as Pickers from "./pickers.ts";
import * as Projects from "./projects.ts";
import * as Provider from "./provider.ts";
import * as Providers from "./providers.ts";
import * as PullRequests from "./pull-requests.ts";
import * as Queue from "./queue.ts";
import * as Search from "./search.ts";
import * as ShellStream from "./shell-stream.ts";
import * as Sidebar from "./sidebar.ts";
import * as Storage from "./storage.ts";
import * as ThreadStream from "./thread-stream.ts";
import { agentCaller, register as offerWorkspaces } from "./workspace-offer.ts";
import * as Writing from "./writing.ts";

const ResponseStreaming = Setting.make("threads.responseStreaming", {
  title: "How an agent's answer streams in",
  description: "By paragraph, or the whole turn at once.",
  schema: ResponseStreamingMode,
  default: DEFAULT_SERVER_SETTINGS.responseStreamingMode,
});

const ContinueAfterRestart = Setting.make("threads.continueAfterRestart", {
  title: "Continue threads after the kernel restarts",
  description: "Runs a restart cut short pick up where they stopped.",
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.continueThreadsAfterServerUpdate,
});

const Submodules = Setting.make("threads.worktreeSubmodules", {
  title: "Submodules in a thread's worktree",
  description:
    "none leaves them empty; top-level or recursive fetches them from their remotes and writes their URLs into the repository's Git config.",
  schema: WorktreeSubmodules,
  default: "none" as const,
});

const AutoSettleAfterDays = Setting.make("threads.autoSettleAfterDays", {
  title: "Settle threads after days without activity",
  description:
    "From 1 to 90 days; 0 turns it off. A pinned or snoozed thread, one that runs or waits for an answer, and one with threads.setAutoSettle off stay where they are.",
  schema: Schema.Union([Schema.Literal(0), SidebarAutoSettleAfterDays]),
  default: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7,
});

const SettleOnMerge = Setting.make("threads.settleOnMerge", {
  title: "Settle a thread when its pull request merges",
  description:
    "A thread whose pull request merged after it last asked for work settles on its own, unless it is pinned, runs or waits for an answer. One whose pull request was closed without merging settles the same way even with this off, while this or threads.autoSettleAfterDays is on.",
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleOnMerge,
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
});

const CloneFolder = Setting.make("threads.cloneFolder", {
  title: "Folder for cloned repositories",
  description:
    "Where threads.clone puts a repository when no folder is given. Empty means your home folder.",
  schema: Schema.String,
  default: "",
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
    "One row per thread with its section (pinned, active, working, snoozed or settled), its orderKey there and what the row shows; the projects the rows are in; and per project how many older settled threads threads.olderSettled lists. A snapshot, then each row, project or count that changed, also when a snooze ends. Resuming with after sends what changed since that sequence and then resumed, or a snapshot when this kernel no longer knows that sequence.",
  input: Schema.Struct({}),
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
      if (values.length === 0 && !byToken.has(token)) return;
      byToken.set(token, values);
      changed();
    },
    drop: (token: string) => {
      if (byToken.delete(token)) changed();
    },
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
        secrets.set(credential.token, given.secrets);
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

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(ResponseStreaming);
    yield* Setting.declare(ContinueAfterRestart);
    yield* Setting.declare(Submodules);
    yield* Setting.declare(AutoSettleAfterDays);
    yield* Setting.declare(SettleOnMerge);
    yield* Setting.declare(LinkFolders);
    yield* Setting.declare(CloneFolder);
    yield* Setting.declare(Writing.WriterSetting);
    const settings = yield* Setting.Settings;
    const registry = yield* Registry;
    const { path: folder } = yield* DataDirectory;
    const { path: kernelHome } = yield* KernelHome;
    const credentials = yield* Credentials.Credentials;
    const scope = yield* Effect.scope;
    const agents = yield* Providers.make;
    const machine = yield* machineIn(folder);
    const secrets = makeSecrets();

    const runtime = OrchestrationRuntime.layer({
      baseDir: folder,
      cwd: folder,
      environmentId: machine,
      adapters: agents.keepInSync.pipe(Effect.provideService(Registry, registry), Effect.as([])),
      settings: Effect.all({
        responseStreamingMode: Setting.get(ResponseStreaming),
        continueThreadsAfterServerUpdate: Setting.get(ContinueAfterRestart),
        worktreeSubmodules: Setting.get(Submodules),
        autoSettleAfterDays: Setting.get(AutoSettleAfterDays),
        settleOnMerge: Setting.get(SettleOnMerge),
      }).pipe(
        Effect.map(({ autoSettleAfterDays, settleOnMerge, ...chosen }) => ({
          ...DEFAULT_SERVER_SETTINGS,
          ...chosen,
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
            (item.setting.id === AutoSettleAfterDays.id || item.setting.id === SettleOnMerge.id),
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
      ).pipe(Layer.provideMerge(runtime)),
    );

    const linkFolders = Setting.get(LinkFolders).pipe(
      Effect.provideService(Setting.Settings, settings),
      Effect.orElseSucceed(() => []),
    );
    const moves = yield* Handoff.moves({ folder, environmentId: machine }).pipe(
      Effect.provideContext(services),
    );
    const drive = yield* register(agents, linkFolders, moves, machine).pipe(
      Effect.provideContext(services),
    );
    yield* Lifecycle.register(drive);
    yield* IssueLinks.register(drive).pipe(Effect.provideContext(services));
    yield* Groups.register(drive).pipe(Effect.provideContext(services));
    yield* PullRequestLinks.register(drive).pipe(Effect.provideContext(services));
    yield* Attachments.register.pipe(Effect.provideContext(services));
    yield* Composer.register(drive, agents.list).pipe(Effect.provideContext(services));
    yield* Pickers.register(drive, linkFolders).pipe(Effect.provideContext(services));
    yield* Queue.register(drive).pipe(Effect.provideContext(services));
    yield* Search.register(drive).pipe(Effect.provideContext(services));
    yield* Delegation.register(drive).pipe(Effect.provideContext(services));
    yield* Fork.register(drive).pipe(Effect.provideContext(services));
    const folders = yield* GitFolders.register.pipe(Effect.provideContext(services));
    yield* offerWorkspaces(machine).pipe(Effect.provideContext(services));
    yield* Projects.register(folders).pipe(Effect.provideContext(services));
    yield* Handoff.register({
      drive,
      agents,
      linkFolders,
      submodules: Setting.get(Submodules).pipe(
        Effect.provideService(Setting.Settings, settings),
        Effect.orElseSucceed(() => "none" as const),
      ),
      folder,
    }).pipe(Effect.provideContext(services));
    yield* Clone.register({
      cloneFolder: Setting.get(CloneFolder).pipe(
        Effect.provideService(Setting.Settings, settings),
        Effect.orElseSucceed(() => ""),
      ),
    }).pipe(Effect.provideContext(services));
    yield* Storage.register.pipe(Effect.provideContext(services));
    yield* Writing.register(agents.list, folder).pipe(Effect.provideContext(services));
    yield* ShellStream.register.pipe(Effect.provideContext(services));
    yield* Stream.handle(Shell, (input, { after }) => ShellStream.subscribe(input, after)).pipe(
      Effect.provideContext(services),
    );
    const sidebarJournal = yield* Sidebar.makeJournal;
    yield* Stream.handle(SidebarStream, (_, { after }) =>
      ShellStream.sidebar(machine, sidebarJournal, after),
    ).pipe(Effect.provideContext(services));
    yield* Stream.handle(Thread, (input, { after }) => ThreadStream.subscribe(input, after)).pipe(
      Effect.provideContext(services),
    );
  }),
});
