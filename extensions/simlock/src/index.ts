import { SettingLayer } from "@unblock/contracts/setting";
import * as Source from "@unblock/extension-device/source";
import { Command, DataDirectory, Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Gateway from "./gateway.ts";
import * as Simlock from "./simlock.ts";

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const Limits = {
  most: between(1, 20),
  minutes: between(5, 240),
};

const Connection = Setting.make("simlock.gateway", {
  title: "Simlock gateway",
  description: "The gateway that lends devices, its agent token and how much to borrow.",
  schema: Schema.Struct({
    url: Schema.String,
    token: Schema.optional(Setting.Secret),
    ...Limits,
  }),
  default: { url: "", most: 2, minutes: 60 },
  ui: { page: "devices", scopes: ["user", "space"], hidden: true },
});

const Connect = Command.make("simlock.connect", {
  title: "Connect Simlock",
  description:
    "Saves a Simlock gateway and an agent token for it, after checking both. Leave the token out to keep the saved one. Connects nothing and answers the commands to run first when the gateway or its workers have something off that Unblock needs.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({
    url: Schema.String,
    token: Schema.optionalKey(Schema.String),
    most: Schema.optionalKey(Limits.most),
    minutes: Schema.optionalKey(Limits.minutes),
    layer: Schema.optionalKey(SettingLayer),
  }),
  output: Schema.Struct({
    connected: Schema.Boolean,
    turnOn: Schema.Struct({
      gateway: Schema.Array(Schema.String),
      workers: Schema.Array(Schema.String),
    }),
  }),
});

const Disconnect = Command.make("simlock.disconnect", {
  title: "Disconnect Simlock",
  description: "Gives back every device and forgets the gateway and its token.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({ layer: Schema.optionalKey(SettingLayer) }),
  output: Schema.Struct({}),
});

const fail = (reason: string) => new Command.Failure({ reason });
const said = (error: unknown) => fail(error instanceof Error ? error.message : String(error));

const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : undefined);

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declareSection({
      id: "simlock.pool",
      page: "devices",
      titleKey: "section.pools",
      sectionOrder: 30,
      order: 10,
      scopes: ["user", "space"],
      view: "simlock.settings",
      settings: [Connection.id],
      searchTerms: [{ title: "Simlock", keywords: ["pool", "gateway", "simulator", "emulator"] }],
    });
    yield* Setting.declare(Connection);
    const { path: data } = yield* DataDirectory;
    const tool = yield* Effect.acquireRelease(
      Effect.sync(() => Source.agentTool(data)),
      ({ close }) => Effect.promise(close),
    );

    let limits: Simlock.Limits = Connection.default;
    let current: { readonly key: string; readonly scope: Scope.Closeable } | undefined;
    const leave = Effect.suspend(() => {
      const old = current;
      current = undefined;
      return old === undefined ? Effect.void : Scope.close(old.scope, Exit.void);
    });
    yield* Effect.addFinalizer(() => leave);

    const turns = yield* Semaphore.make(1);
    /** Offers the devices of the saved gateway. New limits alone end no lease. */
    const apply = Effect.gen(function* () {
      const { url, token, most, minutes } = yield* Setting.get(Connection).pipe(
        Effect.orElseSucceed(() => Connection.default),
      );
      limits = { most, minutes };
      const key = JSON.stringify([url, token]);
      if (current?.key === key) return;
      yield* leave;
      if (originOf(url) === undefined || !token) return;
      const scope = yield* Scope.make();
      current = { key, scope };
      yield* Effect.gen(function* () {
        const host = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Simlock.make({ gateway: Gateway.make({ url, token }), limits: () => limits, tool }),
          ),
          ({ close }) => Effect.promise(close),
        );
        yield* ExtensionPoint.contribute(Source.point, {
          descriptor: { title: "Simlock" },
          implementation: host,
        });
      }).pipe(Scope.provide(scope));
    });
    const follow = turns.withPermits(1)(apply);
    yield* follow;
    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.filter(
        ({ item }) => item._tag !== "Changed" || item.setting.id === Connection.id,
      ),
      EffectStream.runForEach(() => follow),
      Effect.forkScoped,
    );

    yield* Command.handle(Connect, ({ url: typed, token, most, minutes, layer = "user" }) =>
      Effect.gen(function* () {
        const url = typed.trim().replace(/\/+$/, "");
        if (!/^https?:\/\//i.test(url) || originOf(url) === undefined) {
          return yield* fail("Enter an address that starts with https://.");
        }
        const saved = yield* Setting.get(Connection).pipe(Effect.mapError(said));
        const kept = originOf(saved.url) === originOf(url) ? saved.token : undefined;
        const used = token?.trim() || kept;
        if (used === undefined) return yield* fail("Enter an agent token for this gateway.");
        const gateway = Gateway.make({ url, token: used });
        const turnOn = yield* Effect.tryPromise({
          try: async () => {
            await gateway.check();
            return gateway.missing();
          },
          catch: said,
        });
        if (turnOn.gateway.length + turnOn.workers.length > 0) return { connected: false, turnOn };
        yield* Setting.set(
          Connection.id,
          { url, token: used, most: most ?? saved.most, minutes: minutes ?? saved.minutes },
          layer,
        ).pipe(Effect.andThen(follow), Effect.mapError(said));
        return { connected: true, turnOn };
      }),
    );
    yield* Command.handle(Disconnect, ({ layer = "user" }) =>
      Effect.gen(function* () {
        yield* Setting.reset(Connection.id, layer);
        // A space without its own gateway has everyone's, unless it says it has none.
        const { url } = yield* Setting.get(Connection);
        if (url !== "") yield* Setting.set(Connection.id, Connection.default, layer);
        yield* follow;
        return {};
      }).pipe(Effect.mapError(said)),
    );
  }),
});
