import { DEFAULT_SERVER_SETTINGS } from "@unblock/orchestration-contracts";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ModelManifest from "@unblock/orchestration/provider/ModelManifest";
import * as ServerSettings from "@unblock/orchestration/serverSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const CHECK_INTERVAL = "15 minutes";

const from = (url: Effect.Effect<string>) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.mapRequestEffect(client, (request) =>
        Effect.map(url, (address) => HttpClientRequest.setUrl(request, address)),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));

const settings = (url: Effect.Effect<string>) =>
  Layer.succeed(ServerSettings.ServerSettingsService, {
    getSettings: Effect.map(url, (address) => ({
      ...DEFAULT_SERVER_SETTINGS,
      enableProviderUpdateChecks: address !== "",
    })),
    updateSettings: ServerSettings.refuseUpdate,
    streamChanges: Stream.empty,
    subscribeChanges: Effect.succeed(Stream.empty),
  });

/** The saved list, then each one a check or a new address brings. An empty `url` never fetches. */
export const lists = (input: {
  readonly folder: string;
  readonly url: Effect.Effect<string>;
  readonly urlChanges: Stream.Stream<unknown>;
}) =>
  Stream.unwrap(
    Effect.map(ModelManifest.make, (service) =>
      Stream.concat(
        Stream.fromEffect(service.current),
        Stream.merge(
          Stream.tick(CHECK_INTERVAL).pipe(Stream.mapEffect(() => service.refresh)),
          input.urlChanges.pipe(Stream.mapEffect(() => service.forceRefresh)),
        ),
      ),
    ),
  ).pipe(
    Stream.provide(
      Layer.mergeAll(
        from(input.url),
        settings(input.url),
        ServerConfig.layer(input.folder, input.folder),
      ),
    ),
  );
