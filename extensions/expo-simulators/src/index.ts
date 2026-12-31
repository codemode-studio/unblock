import * as NodePath from "node:path";

import { SettingLayer } from "@unblock/contracts/setting";
import * as Source from "@unblock/extension-device/source";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import { Command, DataDirectory, Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Api from "./api.ts";
import * as Ledger from "./ledger.ts";
import * as Project from "./project.ts";
import * as Sessions from "./sessions.ts";

const SWEEP_EVERY = "1 minute";

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const Limits = {
  most: between(1, 20),
  minutes: between(1, 115),
  idle: between(1, 60),
};
const ExpoProject = Schema.Struct({ id: Schema.String, name: Schema.String });

const Account = Setting.make("expo-simulators.account", {
  title: "Expo account",
  description: "The access token Expo Simulators run with, their project and when they stop.",
  schema: Schema.Struct({
    token: Schema.optional(Setting.Secret),
    project: Schema.optional(ExpoProject),
    ...Limits,
  }),
  default: { most: 2, minutes: 30, idle: 10 },
  ui: { page: "devices", scopes: ["user", "space"], hidden: true },
});

/** Where Expo answers, which only a stand-in changes. */
const ApiUrl = Setting.make("expo-simulators.apiUrl", {
  title: "Expo API address",
  description: "Where Expo's API is.",
  schema: Schema.String,
  default: Api.EXPO,
  ui: { page: "devices", hidden: true },
});

const Connect = Command.make("expo-simulators.connect", {
  title: "Connect Expo Simulators",
  description:
    "Saves an Expo access token after checking it, the project sessions run under and when they stop. Leave the token out to keep the saved one. Without a project each session uses the thread's. Sessions bill the Expo account.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({
    token: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.NullOr(ExpoProject)),
    most: Schema.optionalKey(Limits.most),
    minutes: Schema.optionalKey(Limits.minutes),
    idle: Schema.optionalKey(Limits.idle),
    layer: Schema.optionalKey(SettingLayer),
  }),
  output: Schema.Struct({}),
});

const Projects = Command.make("expo-simulators.projects", {
  title: "List Expo projects",
  description: "The projects an Expo access token reaches: the given one, or the saved one.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({ token: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ projects: Schema.Array(ExpoProject) }),
});

const Disconnect = Command.make("expo-simulators.disconnect", {
  title: "Disconnect Expo Simulators",
  description: "Stops every session and forgets the access token.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({ layer: Schema.optionalKey(SettingLayer) }),
  output: Schema.Struct({}),
});

const fail = (reason: string) => new Command.Failure({ reason });
const said = (error: unknown) => fail(error instanceof Error ? error.message : String(error));

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declareSection({
      id: "expo-simulators.pool",
      page: "devices",
      titleKey: "section.pools",
      sectionOrder: 30,
      order: 20,
      scopes: ["user", "space"],
      view: "expo-simulators.settings",
      settings: [Account.id],
      searchTerms: [
        { title: "Expo Simulators", keywords: ["eas", "expo", "cloud", "simulator", "emulator"] },
      ],
    });
    yield* Setting.declare(Account);
    yield* Setting.declare(ApiUrl);
    const { path: data } = yield* DataDirectory;
    const tool = yield* Effect.acquireRelease(
      Effect.sync(() => Source.agentTool(data)),
      ({ close }) => Effect.promise(close),
    );
    const ledger = Ledger.make(NodePath.join(data, "sessions.json"));
    const context = yield* Effect.context<Extension.Services>();

    const saved = Setting.get(Account).pipe(Effect.orElseSucceed(() => Account.default));
    const apiFor = (token: string) =>
      Setting.get(ApiUrl).pipe(
        Effect.orElseSucceed(() => ApiUrl.default),
        Effect.map((url) => Api.make(token, url)),
      );

    let account: typeof Account.schema.Type = Account.default;
    const projectOf = async (thread: string | undefined) => {
      if (account.project !== undefined) return account.project.id;
      const folder = await Effect.gen(function* () {
        const [threads] = yield* ExtensionPoint.contributions(Workspaces.point);
        if (thread === undefined || threads === undefined) return undefined;
        return (yield* threads.implementation.thread(thread))?.folder;
      }).pipe(Effect.runPromiseWith(context));
      const project = folder === undefined ? undefined : Project.of(folder);
      if (project !== undefined) return project;
      throw new Error(
        folder === undefined
          ? "Choose a project for Expo Simulators in Settings, under Devices."
          : "This thread's folder doesn't say which Expo project it is. Choose one in Settings, under Devices.",
      );
    };

    let current: { readonly key: string; readonly scope: Scope.Closeable } | undefined;
    const leave = Effect.suspend(() => {
      const old = current;
      current = undefined;
      return old === undefined ? Effect.void : Scope.close(old.scope, Exit.void);
    });
    yield* Effect.addFinalizer(() => leave);

    const turns = yield* Semaphore.make(1);
    /** Offers the simulators of the saved account. A new project or limits alone stop none. */
    const apply = Effect.gen(function* () {
      account = yield* saved;
      const { token } = account;
      if (current?.key === (token ?? "")) return;
      yield* leave;
      if (!token) return;
      const scope = yield* Scope.make();
      current = { key: token, scope };
      yield* Effect.gen(function* () {
        const api = yield* apiFor(token);
        const host = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Sessions.make({ api, ledger, tool, limits: () => account, project: projectOf }),
          ),
          ({ close }) => Effect.promise(close),
        );
        yield* ExtensionPoint.contribute(Source.point, {
          descriptor: { title: "Expo Simulators" },
          implementation: host,
        });
        yield* Effect.tryPromise(() => ledger.sweep(api)).pipe(
          Effect.catch((error) => Effect.logWarning("Expo sessions left behind", error)),
          Effect.repeat(Schedule.spaced(SWEEP_EVERY)),
          Effect.forkScoped,
        );
      }).pipe(Scope.provide(scope));
    });
    const follow = turns.withPermits(1)(apply);
    yield* follow;
    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.filter(({ item }) => item._tag !== "Changed" || item.setting.id === Account.id),
      EffectStream.runForEach(() => follow),
      Effect.forkScoped,
    );

    const projects = (typed: string | undefined) =>
      Effect.gen(function* () {
        const token = typed?.trim() || (yield* Setting.get(Account)).token;
        if (!token) return yield* fail("Enter an access token.");
        const api = yield* apiFor(token);
        const found = yield* Effect.tryPromise({ try: api.projects, catch: said });
        return { token, found };
      }).pipe(Effect.mapError(said));

    yield* Command.handle(Projects, ({ token }) =>
      projects(token).pipe(Effect.map(({ found }) => ({ projects: found }))),
    );
    yield* Command.handle(Connect, ({ token: typed, project, layer = "user", ...limits }) =>
      Effect.gen(function* () {
        const { token } = yield* projects(typed);
        const { project: before, token: _, ...rest } = yield* saved;
        const chosen = project === undefined ? before : (project ?? undefined);
        const next = { ...rest, ...limits };
        if (next.idle > next.minutes) {
          return yield* fail("A session can't be idle for longer than it runs.");
        }
        yield* Setting.set(
          Account.id,
          { ...next, token, ...(chosen === undefined ? {} : { project: chosen }) },
          layer,
        ).pipe(Effect.andThen(follow), Effect.mapError(said));
        return {};
      }),
    );
    yield* Command.handle(Disconnect, ({ layer = "user" }) =>
      Effect.gen(function* () {
        yield* Setting.reset(Account.id, layer);
        // A space without its own account has everyone's, unless it says it has none.
        const { token } = yield* Setting.get(Account);
        if (token) yield* Setting.set(Account.id, Account.default, layer);
        yield* follow;
        return {};
      }).pipe(Effect.mapError(said)),
    );
  }),
});
