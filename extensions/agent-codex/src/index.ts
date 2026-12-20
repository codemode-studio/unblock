import * as Provider from "@unblock/extension-threads/provider";
import {
  type CodexSettings,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import { Command, Extension, ExtensionPoint, Extensions, Setting } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  adapterFor,
  catalogModels,
  descriptorFor,
  type Identity,
  probe,
  DEFAULT_IDENTITY,
  settingsFor,
  textGenerationFor,
} from "./codex.ts";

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
  input: Schema.Struct({}),
  output: Provider.Descriptor,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Program);
    yield* Setting.declare(LaunchArguments);
    yield* Setting.declare(Home);
    yield* Setting.declare(Instances);

    const context = yield* Effect.context<Extension.Services>();
    const outer = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    const offered = new Map<
      string,
      {
        readonly key: string;
        readonly scope: Scope.Closeable;
        readonly authScope: Scope.Closeable;
        readonly auth: NonNullable<Provider.Implementation["auth"]>;
        readonly settings: CodexSettings;
        readonly usage: ReturnType<typeof Provider.reportedUsageLimits>;
      }
    >();

    const entries = Effect.map(
      Effect.all({
        program: Setting.get(Program),
        launchArguments: Setting.get(LaunchArguments),
        home: Setting.get(Home),
        instances: Setting.get(Instances),
      }),
      (input) =>
        Provider.resolveInstances(DEFAULT_IDENTITY, Program.default, input).map(
          ({ identity, chosen }) => ({ identity, settings: settingsFor(chosen) }),
        ),
    );

    let triggerRefresh: Effect.Effect<void> = Effect.void;
    const offer = (
      descriptor: Provider.Descriptor,
      settings: CodexSettings,
      identity: Identity,
      initialUsageLimits?: ServerProviderUsageLimits,
    ) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ descriptor, settings });
        const current = offered.get(identity.id);
        const reusable =
          current && JSON.stringify(current.settings) === JSON.stringify(settings)
            ? current
            : undefined;
        const usage = reusable?.usage ?? Provider.reportedUsageLimits();
        if (initialUsageLimits !== undefined) {
          yield* usage.replace(initialUsageLimits);
        }
        if (current?.key === key) return descriptor;
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        if (current && !reusable) yield* Scope.close(current.authScope, Exit.void);
        const scope = yield* Scope.fork(outer);
        const authScope = reusable?.authScope ?? (yield* Scope.fork(outer));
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
        offered.set(identity.id, { key, scope, authScope, auth, settings, usage });
        const models = Effect.succeed(descriptor.models ?? catalogModels);
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: adapterFor(settings, usage.onUsageLimits, identity, models),
            textGeneration: textGenerationFor(settings, identity),
            usageLimits: usage.usageLimits,
            auth,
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

    const refresh = Effect.gen(function* () {
      const configured = yield* entries;
      yield* withdrawRemoved(new Set(configured.map((entry) => entry.identity.id)));
      const results = yield* Effect.forEach(
        configured,
        ({ identity, settings }) =>
          Effect.gen(function* () {
            const probed = yield* probe(settings).pipe(Scope.provide(outer));
            return yield* offer(
              descriptorFor(probed, identity),
              settings,
              identity,
              probed.usageLimits,
            );
          }),
        { concurrency: "unbounded" },
      );
      return results[0]!;
    }).pipe(Semaphore.withPermit(lock), Effect.provideContext(context));
    triggerRefresh = Provider.refreshOnAuthChange(refresh.pipe(Effect.ignore), outer);

    const initial = yield* entries;
    for (const { identity, settings } of initial) {
      yield* offer(
        descriptorFor(
          {
            version: null,
            models: catalogModels,
            reason: `Checking whether ${identity.name} can run.`,
          },
          identity,
        ),
        settings,
        identity,
      );
    }
    const { started } = yield* Extensions.Extensions;
    yield* Effect.andThen(started, refresh).pipe(Effect.ignore, Effect.forkScoped);
    yield* Command.handle(Refresh, () =>
      refresh.pipe(Effect.mapError((cause) => new Command.Failure({ reason: cause.message }))),
    );
    yield* Stream.unwrap(Setting.changes()).pipe(
      Stream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-codex."),
      ),
      Stream.runForEach(() => refresh.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
