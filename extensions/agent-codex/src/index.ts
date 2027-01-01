import * as ModelManifest from "@unblock/extension-threads/model-manifest";
import * as Provider from "@unblock/extension-threads/provider";
import * as History from "@unblock/extension-usage/history";
import {
  type CodexSettings,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import { Command, Extension, ExtensionPoint, Extensions, Setting } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  adapterFor,
  BUNDLED,
  catalogIn,
  descriptorFor,
  type Identity,
  probe,
  DEFAULT_IDENTITY,
  settingsFor,
  textGenerationFor,
} from "./codex.ts";
import { historyFolders } from "./environment.ts";

const Program = Setting.make("agent-codex.program", {
  title: "Codex program",
  description: "Its path, when `codex` is not on PATH.",
  schema: Schema.String,
  default: "codex",
  ui: {
    page: "providers",
    sectionKey: "section.codex",
    sectionOrder: 20,
    order: 10,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.program.label",
    placeholderKey: "setting.program.placeholder",
    mono: true,
  },
});

const LaunchArguments = Setting.make("agent-codex.launchArguments", {
  title: "Extra launch arguments",
  description: "Added to every Codex session, such as --strict-config or -c key=value.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "providers",
    sectionKey: "section.codex",
    sectionOrder: 20,
    order: 20,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.launchArguments.label",
    placeholderKey: "setting.launchArguments.placeholder",
    mono: true,
  },
});

const Home = Setting.make("agent-codex.home", {
  title: "Codex home folder",
  description: "Passed as CODEX_HOME. Empty uses ~/.codex.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "providers",
    sectionKey: "section.codex",
    sectionOrder: 20,
    order: 30,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.home.label",
    hintKey: "setting.home.hint",
    placeholderKey: "setting.home.placeholder",
    mono: true,
  },
});

const Instances = Setting.make("agent-codex.instances", {
  title: "Codex identities",
  description:
    "Additional or customized Codex identities, each with its own id, label, optional accent color and config folder.",
  schema: Schema.Array(Provider.InstanceEntry),
  default: [],
  ui: {
    page: "providers",
    sectionKey: "section.codex",
    sectionOrder: 20,
    order: 40,
    scopes: ["user", "space", "machine"],
    control: "json",
    hidden: true,
  },
});

const Refresh = Command.make("agent-codex.refresh", {
  title: "Check Codex again",
  description:
    "Looks for the codex program and its sign-in again, and offers Codex to threads when it can run.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Provider.RefreshInput,
  output: Provider.Descriptor,
});

const placeholder = (
  identity: Identity,
  models: ReadonlyArray<ServerProviderModel>,
): Provider.Descriptor => ({
  ...descriptorFor(
    { version: null, models, reason: `Checking whether ${identity.name} can run.` },
    identity,
  ),
  checking: true,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Program);
    yield* Setting.declare(LaunchArguments);
    yield* Setting.declare(Home);
    yield* Setting.declare(Instances);

    const context = yield* Effect.context<Extension.Services>();
    const outer = yield* Effect.scope;
    const skills = yield* Effect.promise(() => import("./skills.ts")).pipe(
      Effect.flatMap((loaded) => loaded.make),
      Scope.provide(outer),
      Effect.provideContext(context),
      Effect.cached,
    );
    const offered = new Map<
      string,
      {
        readonly key: string;
        readonly scope: Scope.Closeable;
        readonly authScope: Scope.Closeable;
        readonly auth: NonNullable<Provider.Implementation["auth"]>;
        readonly settings: CodexSettings;
        readonly descriptor: Provider.Descriptor;
        readonly probed: boolean;
        readonly usage: ReturnType<typeof Provider.reportedUsageLimits>;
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

    let known = BUNDLED;
    let triggerRefresh: Effect.Effect<void> = Effect.void;
    let refreshAll: Effect.Effect<unknown, unknown> = Effect.void;
    const checkAgain = Effect.suspend(() => refreshAll);
    const offer = (
      descriptor: Provider.Descriptor,
      settings: CodexSettings,
      identity: Identity,
      options?: {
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
          if (!options?.keepUsage) yield* current.usage.replace(options?.initialUsageLimits);
          return descriptor;
        }
        const usage =
          reusable && options?.keepUsage
            ? reusable.usage
            : Provider.reportedUsageLimits(options?.initialUsageLimits);
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        if (current && !reusable) yield* Scope.close(current.authScope, Exit.void);
        const scope = yield* Scope.fork(outer);
        const authScope = reusable?.authScope ?? (yield* Scope.fork(outer));
        if (!reusable) {
          yield* ExtensionPoint.contribute(History.point, {
            descriptor: {
              agent: identity.id,
              format: "codex",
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
                loaded.makeCodexAuth({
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
        });
        const models = Effect.succeed(descriptor.models ?? known.models);
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: adapterFor(settings, usage.onUsageLimits, identity, models),
            textGeneration: textGenerationFor(settings, identity),
            usageLimits: usage.usageLimits,
            usageChanges: usage.usageChanges,
            auth,
            maintenance: {
              make: ({ npmCacheDir }) =>
                Effect.flatMap(
                  Effect.promise(() => import("./maintenance.ts")),
                  (loaded) => loaded.make(settings, npmCacheDir),
                ),
              checkAgain,
            },
            offered: (folder) =>
              Effect.flatMap(skills, (read) => read(settings, folder)).pipe(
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
              yield* offer(placeholder(identity, known.models), settings, identity, {
                probed: false,
              });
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
                const probed = yield* probe(settings, known).pipe(Scope.provide(outer));
                return yield* offer(descriptorFor(probed, identity), settings, identity, {
                  initialUsageLimits: probed.usageLimits,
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
      yield* offer(placeholder(identity, known.models), settings, identity, { probed: false });
    }
    const { started } = yield* Extensions.Extensions;
    yield* started.pipe(
      Effect.andThen(
        ModelManifest.changes.pipe(
          Stream.runForEach((manifest) => {
            known = catalogIn(manifest);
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
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-codex."),
      ),
      Stream.runForEach(() => refresher.changed.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
