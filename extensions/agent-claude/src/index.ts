import * as Provider from "@unblock/extension-threads/provider";
import {
  type ClaudeSettings,
  ProviderInstanceId,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import {
  type ClaudeScopedLimitNames,
  makeClaudeScopedLimitNames,
} from "@unblock/orchestration/provider/claudeUsageLimits";
import { Command, Extension, ExtensionPoint, Extensions, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  adapterFor,
  DEFAULT_IDENTITY,
  descriptorFor,
  type Identity,
  probe,
  settingsFor,
  textGenerationFor,
} from "./claude.ts";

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
    scopes: ["user", "machine"],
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
    scopes: ["user", "machine"],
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

const InstanceId = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/));

const InstanceEntry = Schema.Struct({
  id: InstanceId,
  name: Schema.String,
  accentColor: Schema.optional(Schema.String),
  program: Schema.optional(Schema.String),
  launchArguments: Schema.optional(Schema.String),
  home: Schema.optional(Schema.String),
});

const Instances = Setting.make("agent-claude.instances", {
  title: "Claude Code identities",
  description:
    "Additional or customized Claude Code identities, each with its own id, label, optional accent color and config folder.",
  schema: Schema.Array(InstanceEntry),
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

const Refresh = Command.make("agent-claude.refresh", {
  title: "Check Claude Code again",
  description:
    "Looks for the claude program and its sign-in again, and offers Claude Code to threads when it can run.",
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
        settings: ClaudeSettings;
        readonly usage: ReturnType<typeof Provider.reportedUsageLimits>;
        readonly scopedLimitNames: Ref.Ref<ClaudeScopedLimitNames>;
      }
    >();

    const entries = Effect.map(
      Effect.all({
        program: Setting.get(Program),
        launchArguments: Setting.get(LaunchArguments),
        home: Setting.get(Home),
        instances: Setting.get(Instances),
      }),
      ({ program, launchArguments, home, instances }) => {
        const list: Array<{ readonly identity: Identity; readonly settings: ClaudeSettings }> = [];
        const baseOverride = instances.find((item) => item.id === DEFAULT_IDENTITY.id);
        list.push({
          identity: baseOverride
            ? {
                id: DEFAULT_IDENTITY.id,
                name: baseOverride.name.trim() || DEFAULT_IDENTITY.name,
                ...(baseOverride.accentColor ? { accentColor: baseOverride.accentColor } : {}),
              }
            : DEFAULT_IDENTITY,
          settings: settingsFor({
            program: baseOverride?.program ?? program,
            launchArguments: baseOverride?.launchArguments ?? launchArguments,
            home: baseOverride?.home ?? home,
          }),
        });
        const seen = new Set<string>([DEFAULT_IDENTITY.id]);
        for (const item of instances) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          list.push({
            identity: {
              id: ProviderInstanceId.make(item.id),
              name: item.name.trim() || item.id,
              ...(item.accentColor ? { accentColor: item.accentColor } : {}),
            },
            settings: settingsFor({
              program: item.program || program,
              launchArguments: item.launchArguments ?? launchArguments,
              home: item.home ?? "",
            }),
          });
        }
        return list;
      },
    );

    let triggerRefresh: Effect.Effect<void> = Effect.void;
    const offer = (
      descriptor: Provider.Descriptor,
      settings: ClaudeSettings,
      identity: Identity,
      scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
      initialUsageLimits?: ServerProviderUsageLimits,
    ) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ descriptor, settings });
        const current = offered.get(identity.id);
        const usage = current?.usage ?? Provider.reportedUsageLimits();
        const names =
          scopedLimitNames ?? current?.scopedLimitNames ?? (yield* makeClaudeScopedLimitNames);
        if (initialUsageLimits !== undefined) {
          yield* usage.replace(initialUsageLimits);
        }
        if (current !== undefined) {
          current.settings = settings;
        }
        if (current?.key === key) return descriptor;
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        const scope = yield* Scope.fork(outer);
        const authScope = current?.authScope ?? (yield* Scope.fork(outer));
        const auth =
          current?.auth ??
          Provider.lazyAuthController(
            identity.id,
            authScope,
            Effect.promise(() => import("./auth.ts")).pipe(
              Effect.flatMap((loaded) =>
                loaded.makeClaudeAuth({
                  instanceId: identity.id,
                  getSettings: () => offered.get(identity.id)?.settings ?? settings,
                  onChanged: Effect.suspend(() => triggerRefresh),
                }),
              ),
              Effect.provideContext(context),
            ),
          );
        offered.set(identity.id, {
          key,
          scope,
          authScope,
          auth,
          settings,
          usage,
          scopedLimitNames: names,
        });
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: adapterFor(settings, usage.onUsageLimits, identity, names),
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
            const names =
              offered.get(identity.id)?.scopedLimitNames ?? (yield* makeClaudeScopedLimitNames);
            const probed = yield* probe(settings, names);
            return yield* offer(
              descriptorFor(probed, identity),
              settings,
              identity,
              names,
              probed.usageLimits,
            );
          }),
        { concurrency: "unbounded" },
      );
      return results[0]!;
    }).pipe(Semaphore.withPermit(lock), Effect.provideContext(context));
    triggerRefresh = refresh.pipe(Effect.ignore);

    const initial = yield* entries;
    for (const { identity, settings } of initial) {
      yield* offer(
        descriptorFor(
          { version: null, reason: `Checking whether ${identity.name} can run.` },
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
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-claude."),
      ),
      Stream.runForEach(() => refresh.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
