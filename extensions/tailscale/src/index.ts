import * as Route from "@unblock/extension-machines/Route";
import { Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Tailscale from "./route.ts";

const Expose = Setting.make("tailscale.expose", {
  title: "Reachable on your tailnet",
  description:
    "Listens on this machine's Tailscale addresses so devices on your tailnet can ask to pair. Pairing is still needed.",
  schema: Schema.Struct({
    enabled: Schema.Boolean,
    port: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))),
  }),
  default: { enabled: false, port: 7300 },
});

const Program = Setting.make("tailscale.program", {
  title: "Tailscale program",
  description: "Its path, when `tailscale` is not on PATH.",
  schema: Schema.NonEmptyString,
  default: "tailscale",
});

const ids = new Set([Expose.id, Program.id]);

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Expose);
    yield* Setting.declare(Program);
    const context = yield* Effect.context<Extension.Services>();
    const settings = Effect.all({
      expose: Setting.get(Expose),
      program: Setting.get(Program),
    }).pipe(Effect.provideContext(context), Effect.orDie);
    const changes = yield* Setting.changes();
    const implementation = yield* Tailscale.make({
      settings,
      changes: changes.pipe(
        Stream.filter(
          ({ item }) =>
            item._tag === "Snapshot" || (item._tag === "Changed" && ids.has(item.setting.id)),
        ),
        Stream.mapEffect(() => settings),
        Stream.orDie,
      ),
    });
    yield* ExtensionPoint.contribute(Route.point, {
      descriptor: Tailscale.DESCRIPTOR,
      implementation,
    });
  }),
});
