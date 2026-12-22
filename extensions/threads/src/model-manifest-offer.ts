import { BUNDLED_MODEL_MANIFEST } from "@unblock/orchestration/provider/ModelManifest";
import { ExtensionPoint, Extensions, Setting } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ModelManifest from "./model-manifest.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const ModelListUrl = Setting.make("threads.modelListUrl", {
  title: "Model list address",
  description:
    "Where Unblock looks for new Claude, Codex and Antigravity models about once an hour. Empty keeps to the list this version came with.",
  schema: Schema.String.check(
    Schema.makeFilter(
      (value) => {
        if (value === "") return true;
        const url = URL.parse(value);
        return (
          url !== null &&
          (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
        );
      },
      { expected: "an https:// address, http:// on this machine, or nothing" },
    ),
  ),
  default:
    process.env.UNBLOCK_MODEL_LIST_URL ??
    "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
  ui: { page: "providers", scopes: ["user"], hidden: true },
});

/** Offers agents the list of models: the one last saved in `folder` first, then each newer one. */
export const register = Effect.fnUntraced(function* (folder: string) {
  yield* Setting.declare(ModelListUrl);
  const newest = yield* SubscriptionRef.make(BUNDLED_MODEL_MANIFEST);
  const ready = yield* Deferred.make<void>();
  yield* ExtensionPoint.offer(ModelManifest.point, {
    descriptor: {},
    implementation: {
      changes: Stream.unwrap(Effect.as(Deferred.await(ready), SubscriptionRef.changes(newest))),
    },
  });
  const settings = yield* Setting.Settings;
  const { started } = yield* Extensions.Extensions;
  yield* started.pipe(
    Effect.andThen(Effect.promise(() => import("./model-manifest-feed.ts"))),
    Effect.flatMap((feed) =>
      feed
        .lists({
          folder,
          url: Setting.get(ModelListUrl).pipe(
            Effect.provideService(Setting.Settings, settings),
            Effect.orElseSucceed(() => ""),
          ),
          urlChanges: Stream.unwrap(Setting.changes()).pipe(
            Stream.filter(
              ({ item }) => item._tag === "Changed" && item.setting.id === ModelListUrl.id,
            ),
            Stream.orDie,
            Stream.provideService(Setting.Settings, settings),
          ),
        })
        .pipe(
          Stream.runForEach((manifest) =>
            Effect.andThen(
              SubscriptionRef.set(newest, manifest),
              Deferred.succeed(ready, undefined),
            ),
          ),
        ),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Couldn't follow the model list.", cause)),
    Effect.ensuring(Deferred.succeed(ready, undefined)),
    Effect.forkScoped,
  );
});
