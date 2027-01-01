import * as ModelManifest from "@unblock/extension-threads/model-manifest";
import * as Provider from "@unblock/extension-threads/provider";
import * as History from "@unblock/extension-usage/history";
import {
  type ClaudeSettings,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import {
  type ClaudeScopedLimitNames,
  makeClaudeScopedLimitNames,
} from "@unblock/orchestration/provider/claudeUsageLimits";
import { fetchClaudeSdk, hasClaudeSdk } from "@unblock/orchestration/host/claude-sdk";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "@unblock/orchestration/provider/ClaudeModelCatalog";
import { Command, Extension, ExtensionPoint, Extensions, KernelHome, Setting } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  adapterFor,
  catalogIn,
  descriptorFor,
  type Identity,
  probe,
  DEFAULT_IDENTITY,
  settingsFor,
  textGenerationFor,
} from "./claude.ts";
import { historyFolders } from "./environment.ts";

const Program = Setting.make("agent-claude.program", {
  title: "Claude Code program",
  description: "Its path, when `claude` is not on PATH.",
  schema: Schema.String,
  default: "claude",
  ui: {
    page: "providers",
    sectionKey: "section.claude",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.program.label",
    placeholderKey: "setting.program.placeholder",
    mono: true,
  },
});

const LaunchArguments = Setting.make("agent-claude.launchArguments", {
  title: "Extra launch arguments",
  description: "Added to every Claude Code session, such as --chrome.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "providers",
    sectionKey: "section.claude",
    sectionOrder: 10,
    order: 20,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.launchArguments.label",
    placeholderKey: "setting.launchArguments.placeholder",
    mono: true,
  },
});

const Home = Setting.make("agent-claude.home", {
  title: "Claude home folder",
  description: "Passed as CLAUDE_CONFIG_DIR. Empty uses ~/.claude.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "providers",
    sectionKey: "section.claude",
    sectionOrder: 10,
    order: 30,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.home.label",
    hintKey: "setting.home.hint",
    placeholderKey: "setting.home.placeholder",
    mono: true,
  },
});

const Instances = Setting.make("agent-claude.instances", {
  title: "Claude Code identities",
  description:
    "Additional or customized Claude Code identities, each with its own id, label, optional accent color and config folder.",
  schema: Schema.Array(Provider.InstanceEntry),
  default: [],
  ui: {
    page: "providers",
    sectionKey: "section.claude",
    sectionOrder: 10,
    order: 40,
    scopes: ["user", "space", "machine"],
    control: "json",
    hidden: true,
  },
});

const McpOnFirstUse = Setting.make("agent-claude.mcpOnFirstUse", {
  title: "Start Claude's MCP servers on first use",
  description:
    "New sessions start a program that Claude Code's own config names as an MCP server when Claude first calls one of its tools, once its tools are known. Off starts each one with every session. Servers added in Unblock always start on first use.",
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "providers",
    sectionKey: "section.claude",
    sectionOrder: 10,
    order: 35,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.mcpOnFirstUse.label",
  },
});

const Refresh = Command.make("agent-claude.refresh", {
  title: "Check Claude Code again",
  description:
    "Looks for the claude program and its sign-in again, and offers Claude Code to threads when it can run.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Provider.RefreshInput,
  output: Provider.Descriptor,
});

const placeholder = (identity: Identity): Provider.Descriptor => ({
  ...descriptorFor(
    { version: null, reason: `Checking whether ${identity.name} can run.` },
    identity,
  ),
  checking: true,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Program);
    yield* Setting.declare(LaunchArguments);
    yield* Setting.declare(Home);
    yield* Setting.declare(McpOnFirstUse);
    yield* Setting.declare(Instances);

    const context = yield* Effect.context<Extension.Services>();
    const outer = yield* Effect.scope;
    const home = (yield* KernelHome).path;
    const offered = new Map<
      string,
      {
        readonly key: string;
        readonly scope: Scope.Closeable;
        readonly authScope: Scope.Closeable;
        readonly auth: NonNullable<Provider.Implementation["auth"]>;
        readonly settings: ClaudeSettings;
        readonly descriptor: Provider.Descriptor;
        readonly probed: boolean;
        readonly usage: ReturnType<typeof Provider.reportedUsageLimits>;
        readonly scopedLimitNames: Ref.Ref<ClaudeScopedLimitNames>;
      }
    >();

    const entries = Effect.map(
      Provider.readInstances(DEFAULT_IDENTITY, {
        program: Program,
        launchArguments: LaunchArguments,
        home: Home,
        instances: Instances,
      }),
      (list) => list.map(({ identity, chosen }) => ({ identity, settings: settingsFor(chosen) })),
    );

    let catalog = BUNDLED_CLAUDE_MODEL_CATALOG;
    const modelCatalog = Effect.sync(() => catalog);
    const mcpOnFirstUse = Setting.get(McpOnFirstUse).pipe(
      Effect.provideContext(context),
      Effect.orElseSucceed(() => false),
    );
    let triggerRefresh: Effect.Effect<void> = Effect.void;
    let refreshAll: Effect.Effect<unknown, unknown> = Effect.void;
    const checkAgain = Effect.suspend(() => refreshAll);
    const offer = (
      descriptor: Provider.Descriptor,
      settings: ClaudeSettings,
      identity: Identity,
      options?: {
        readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames> | undefined;
        readonly initialUsageLimits?: ServerProviderUsageLimits | undefined;
        readonly probed?: boolean;
        readonly keepUsage?: boolean;
      },
    ) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ descriptor, settings });
        const current = offered.get(identity.id);
        const reusable =
          current && JSON.stringify(current.settings) === JSON.stringify(settings)
            ? current
            : undefined;
        const probed = options?.probed ?? current?.probed ?? false;
        if (current?.key === key) {
          if (current.probed !== probed) offered.set(identity.id, { ...current, probed });
          if (options?.scopedLimitNames)
            yield* Ref.set(current.scopedLimitNames, yield* Ref.get(options.scopedLimitNames));
          if (!options?.keepUsage) yield* current.usage.replace(options?.initialUsageLimits);
          return descriptor;
        }
        const usage =
          reusable && options?.keepUsage
            ? reusable.usage
            : Provider.reportedUsageLimits(options?.initialUsageLimits);
        const names =
          options?.scopedLimitNames ??
          (reusable && options?.keepUsage
            ? reusable.scopedLimitNames
            : yield* makeClaudeScopedLimitNames);
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        if (current && !reusable) yield* Scope.close(current.authScope, Exit.void);
        const scope = yield* Scope.fork(outer);
        const authScope = reusable?.authScope ?? (yield* Scope.fork(outer));
        if (!reusable) {
          yield* ExtensionPoint.contribute(History.point, {
            descriptor: {
              agent: identity.id,
              format: "claude",
              folders: yield* historyFolders(settings.homePath),
            },
            implementation: null,
          }).pipe(Scope.provide(authScope));
        }
        const auth =
          reusable?.auth ??
          Provider.lazyAuthController(
            identity.id,
            authScope,
            Effect.promise(() => import("./auth.ts")).pipe(
              Effect.flatMap((loaded) =>
                loaded.makeClaudeAuth({
                  instanceId: identity.id,
                  getSettings: () => settings,
                  onChanged: Effect.suspend(() => triggerRefresh),
                }),
              ),
              Effect.provideContext(Context.omit(Scope.Scope)(context)),
            ),
          );
        offered.set(identity.id, {
          key,
          scope,
          authScope,
          auth,
          settings,
          descriptor,
          probed,
          usage,
          scopedLimitNames: names,
        });
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: adapterFor(
              settings,
              usage.onUsageLimits,
              identity,
              names,
              modelCatalog,
              mcpOnFirstUse,
            ),
            textGeneration: textGenerationFor(settings, identity, modelCatalog),
            usageLimits: usage.usageLimits,
            usageChanges: usage.usageChanges,
            auth,
            terminalSignIn: (methodId) =>
              Effect.promise(() => import("./auth.ts")).pipe(
                Effect.flatMap((loaded) => loaded.signInProgram(settings, methodId)),
                Effect.provideContext(context),
              ),
            maintenance: {
              make: ({ npmCacheDir }) =>
                Effect.flatMap(
                  Effect.promise(() => import("./maintenance.ts")),
                  (loaded) => loaded.make(settings, npmCacheDir),
                ),
              checkAgain,
            },
            offered: (folder) =>
              Effect.promise(() => import("./skills.ts")).pipe(
                Effect.flatMap((loaded) => loaded.offeredBy(settings, folder)),
                Effect.provideContext(context),
              ),
            context: (session) =>
              Effect.promise(() => import("./context.ts")).pipe(
                Effect.flatMap((loaded) => loaded.contextOf(settings, session)),
                Effect.provideContext(context),
              ),
          },
        }).pipe(Scope.provide(scope));
        return descriptor;
      });

    const withdrawRemoved = (activeIds: ReadonlySet<string>) =>
      Effect.gen(function* () {
        for (const [id, current] of offered) {
          if (activeIds.has(id)) continue;
          offered.delete(id);
          yield* Scope.close(current.scope, Exit.void);
          yield* Scope.close(current.authScope, Exit.void);
        }
      });

    const refresher = yield* Provider.makeRefresh({
      read: entries.pipe(Effect.provideContext(context)),
      signatureOf: (configured) => JSON.stringify(configured),
      run: (configured, mode) =>
        Effect.gen(function* () {
          yield* withdrawRemoved(new Set(configured.map((entry) => entry.identity.id)));
          for (const { identity, settings } of configured) {
            if (!offered.has(identity.id)) {
              yield* offer(placeholder(identity), settings, identity, { probed: false });
            }
          }
          const results = yield* Effect.forEach(
            configured,
            ({ identity, settings }) =>
              Effect.gen(function* () {
                const current = offered.get(identity.id);
                if (
                  mode === "changed" &&
                  current !== undefined &&
                  current.probed &&
                  JSON.stringify(current.settings) === JSON.stringify(settings)
                ) {
                  return yield* offer(
                    Provider.withIdentity(current.descriptor, identity),
                    settings,
                    identity,
                    { probed: true, keepUsage: true },
                  );
                }
                const probed = yield* probe(settings);
                if (probed.reason === undefined && !hasClaudeSdk()) {
                  const waiting = (reason: string) =>
                    descriptorFor({ ...probed, reason }, identity, catalog);
                  yield* offer(
                    waiting("Downloading Anthropic’s Claude Agent SDK from npm…"),
                    settings,
                    identity,
                    { probed: false },
                  );
                  const missing = yield* Effect.flip(fetchClaudeSdk(home)).pipe(Effect.option);
                  if (missing._tag === "Some") {
                    return yield* offer(waiting(missing.value.message), settings, identity, {
                      probed: true,
                    });
                  }
                }
                const descriptor = descriptorFor(probed, identity, catalog);
                yield* offer(descriptor, settings, identity, { probed: true, keepUsage: true });
                const names = yield* makeClaudeScopedLimitNames;
                return yield* offer(descriptor, settings, identity, {
                  scopedLimitNames: names,
                  initialUsageLimits: yield* (
                    probed.readUsageLimits?.(names) ?? Effect.succeed(undefined)
                  ),
                  probed: true,
                });
              }),
            { concurrency: "unbounded" },
          );
          return results[0]!;
        }).pipe(Effect.provideContext(context)),
    });
    refreshAll = refresher.all;
    triggerRefresh = Provider.refreshOnAuthChange(refresher.all.pipe(Effect.ignore), outer);

    const initial = yield* entries;
    for (const { identity, settings } of initial) {
      yield* offer(placeholder(identity), settings, identity, { probed: false });
    }
    const { started } = yield* Extensions.Extensions;
    yield* started.pipe(
      Effect.andThen(
        ModelManifest.changes.pipe(
          Stream.runForEach((manifest) => {
            catalog = catalogIn(manifest);
            return Effect.ignore(refresher.all);
          }),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Command.handle(Refresh, (input, caller) =>
      (input.onlyChanged === true ? refresher.changed : refresher.full).pipe(
        Effect.map(Provider.descriptorFor(caller)),
        Effect.mapError((cause) => new Command.Failure({ reason: cause.message })),
      ),
    );
    yield* Stream.unwrap(Setting.changes()).pipe(
      Stream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-claude."),
      ),
      Stream.runForEach(() => refresher.changed.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
