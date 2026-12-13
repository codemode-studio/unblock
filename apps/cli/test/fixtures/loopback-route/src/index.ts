import * as Route from "@unblock/extension-machines/route";
import { Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const Expose = Setting.make("loopback-route.expose", {
  title: "Listen on loopback",
  schema: Schema.Struct({ enabled: Schema.Boolean, port: Schema.Int }),
  default: { enabled: false, port: 0 },
});

const Peers = Setting.make("loopback-route.peers", {
  title: "Machines to list",
  schema: Schema.Array(Route.Candidate),
  default: [],
});

const exposureOf = ({ enabled, port }: typeof Expose.default): Route.Exposure =>
  enabled
    ? {
        status: {
          _tag: "Ready",
          addresses: [{ route: "loopback-route", url: `ws://127.0.0.1:${port}/ws`, order: 5 }],
        },
        binds: [{ host: "127.0.0.1", port }],
      }
    : { status: { _tag: "Off" }, binds: [] };

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Expose);
    yield* Setting.declare(Peers);
    const context = yield* Effect.context<Extension.Services>();
    const changes = yield* Setting.changes();
    const current = Setting.get(Expose).pipe(
      Effect.map(exposureOf),
      Effect.catch((error) =>
        Effect.succeed<Route.Exposure>({
          status: { _tag: "Unavailable", reason: "other", message: error.message },
          binds: [],
        }),
      ),
      Effect.provideContext(context),
    );
    yield* ExtensionPoint.contribute(Route.point, {
      descriptor: {
        id: "loopback-route",
        title: "Loopback",
        order: 5,
        setting: "loopback-route.expose",
      },
      implementation: {
        exposure: changes.pipe(
          Stream.filter(
            ({ item }) =>
              item._tag === "Snapshot" ||
              (item._tag === "Changed" && item.setting.id === Expose.id),
          ),
          Stream.mapEffect(() => current),
          Stream.orDie,
        ),
        discover: Setting.get(Peers).pipe(
          Effect.mapError(
            (error) => new Route.RouteUnavailable({ reason: "other", message: error.message }),
          ),
          Effect.provideContext(context),
        ),
        hint: (address) => Effect.succeed(`loopback says ${address}`),
        explain: (bind, failure) =>
          Effect.succeed(
            failure === "in-use"
              ? new Route.RouteUnavailable({
                  reason: "port-taken",
                  message: `Loopback says ${bind.host}:${bind.port} belongs to another program.`,
                })
              : undefined,
          ),
      },
    });
  }),
});
