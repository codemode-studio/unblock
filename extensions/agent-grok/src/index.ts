import * as NodeFS from "node:fs";

import * as Provider from "@unblock/extension-threads/provider";
import {
  ProviderInstanceId,
  type ServerProviderUsageLimits,
} from "@unblock/orchestration-contracts";
import {
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Extensions,
  Setting,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  adapterFor,
  type Chosen,
  DEFAULT_IDENTITY,
  descriptorFor,
  type Identity,
  probe,
} from "./grok.ts";

const Program = Setting.make("agent-grok.program", {
  title: "Grok Build program",
  description: "Its path, when `grok` is not on PATH.",
  schema: Schema.String,
  default: "grok",
  ui: {
    page: "providers",
    sectionKey: "section.grok",
    sectionOrder: 40,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.program.label",
    placeholderKey: "setting.program.placeholder",
    mono: true,
  },
});

const LaunchArguments = Setting.make("agent-grok.launchArguments", {
  title: "Extra launch arguments",
  description: "Added to every Grok Build ACP session.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "providers",
    sectionKey: "section.grok",
    sectionOrder: 40,
    order: 20,
    scopes: ["user", "machine"],
    labelKey: "setting.launchArguments.label",
    placeholderKey: "setting.launchArguments.placeholder",
    mono: true,
  },
});

const Home = Setting.make("agent-grok.home", {
  title: "Grok home folder",
  description: "Passed as GROK_HOME. Empty uses ~/.grok.",
  schema: Schema.String,
  default: "",
  ui: {
    page: "providers",
    sectionKey: "section.grok",
    sectionOrder: 40,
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

const Instances = Setting.make("agent-grok.instances", {
  title: "Grok Build identities",
  description:
    "Additional or customized Grok Build identities, each with its own id, label, optional accent color and config folder.",
  schema: Schema.Array(InstanceEntry),
  default: [],
  ui: {
    page: "providers",
    sectionKey: "section.grok",
    sectionOrder: 40,
    order: 40,
    scopes: ["user", "space", "machine"],
    control: "json",
    hidden: true,
  },
});

const Refresh = Command.make("agent-grok.refresh", {
  title: "Check Grok Build again",
  description:
    "Looks for the grok program and its sign-in again, and offers Grok Build to threads when it can run.",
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

    const { path: folder } = yield* DataDirectory;
    yield* Effect.sync(() => NodeFS.mkdirSync(folder, { recursive: true }));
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
        chosen: Chosen;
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
      ({ program, launchArguments, home, instances }) => {
        const list: Array<{ readonly identity: Identity; readonly chosen: Chosen }> = [];
        const baseOverride = instances.find((item) => item.id === DEFAULT_IDENTITY.id);
        list.push({
          identity: baseOverride
            ? {
                id: DEFAULT_IDENTITY.id,
                name: baseOverride.name.trim() || DEFAULT_IDENTITY.name,
                ...(baseOverride.accentColor ? { accentColor: baseOverride.accentColor } : {}),
              }
            : DEFAULT_IDENTITY,
          chosen: {
            program: baseOverride?.program ?? program,
            launchArguments: baseOverride?.launchArguments ?? launchArguments,
            home: baseOverride?.home ?? home,
          },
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
            chosen: {
              program: item.program || program,
              launchArguments: item.launchArguments ?? launchArguments,
              home: item.home ?? "",
            },
          });
        }
        return list;
      },
    );

    let triggerRefresh: Effect.Effect<void> = Effect.void;
    const offer = (
      descriptor: Provider.Descriptor,
      chosen: Chosen,
      identity: Identity,
      initialUsageLimits?: ServerProviderUsageLimits,
    ) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ descriptor, chosen });
        const current = offered.get(identity.id);
        const usage = current?.usage ?? Provider.reportedUsageLimits();
        if (initialUsageLimits !== undefined) {
          yield* usage.replace(initialUsageLimits);
        }
        if (current !== undefined) {
          current.chosen = chosen;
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
                loaded.makeGrokAuth({
                  instanceId: identity.id,
                  getChosen: () => offered.get(identity.id)?.chosen ?? chosen,
                  onChanged: Effect.suspend(() => triggerRefresh),
                }),
              ),
              Effect.provideContext(context),
            ),
          );
        offered.set(identity.id, { key, scope, authScope, auth, chosen, usage });
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: adapterFor(chosen, identity),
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
        ({ identity, chosen }) =>
          Effect.gen(function* () {
            const probed = yield* probe(chosen, folder, identity);
            return yield* offer(
              descriptorFor(probed, identity),
              chosen,
              identity,
              probed.usageLimits,
            );
          }),
        { concurrency: "unbounded" },
      );
      return results[0]!;
    }).pipe(Semaphore.withPermit(lock), Effect.provideContext(context));
    triggerRefresh = refresh.pipe(Effect.ignore);

    const initial = yield* entries;
    for (const { identity, chosen } of initial) {
      yield* offer(
        descriptorFor(
          {
            version: null,
            models: [],
            reason: `Checking whether ${identity.name} can run.`,
          },
          identity,
        ),
        chosen,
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
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-grok."),
      ),
      Stream.runForEach(() => refresh.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
