import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { MachineId } from "@unblock/contracts/machine";
import { serialization } from "@unblock/contracts/rpc";
import * as Kernel from "@unblock/kernel";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as RpcServer from "effect/rpc/RpcServer";

import * as FileSecretStore from "./FileSecretStore.ts";
import * as Identity from "./identity.ts";
import * as NodeExtensionLoader from "./NodeExtensionLoader.ts";
import * as NodeRemoteListener from "./NodeRemoteListener.ts";
import { resolvePaths, runDirectoryExists } from "./paths.ts";
import * as RecursiveWatch from "./RecursiveWatch.ts";

export class KernelAlreadyRunning extends Schema.TaggedError<KernelAlreadyRunning>()(
  "KernelAlreadyRunning",
  { socket: Schema.String },
) {
  override get message() {
    return `A kernel is already running on ${this.socket}.`;
  }
}

const isListening = (socket: string) =>
  Effect.promise(
    () =>
      new Promise<boolean>((resolve) => {
        const connection = NodeNet.connect(socket);
        connection.once("connect", () => {
          connection.destroy();
          resolve(true);
        });
        connection.once("error", () => resolve(false));
      }),
  );

/** A kernel that died without closing leaves its socket file behind. */
const claimSocket = Effect.fnUntraced(function* (paths: ReturnType<typeof resolvePaths>) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(paths.runDirectory, { recursive: true, mode: 0o700 });
  yield* runDirectoryExists(paths.runDirectory);
  if (yield* isListening(paths.socket)) {
    return yield* new KernelAlreadyRunning({ socket: paths.socket });
  }
  yield* fs.remove(paths.socket, { force: true });
});

export const serve = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(resolvePaths().home, { recursive: true });
  const paths = resolvePaths();
  yield* claimSocket(paths);
  yield* fs.makeDirectory(NodePath.dirname(paths.database), { recursive: true });
  yield* NodeExtensionLoader.linkHostPackages(paths.spacePackages, paths.builtinExtensions);
  const key = yield* Identity.load(paths.kernelKey);

  return yield* Layer.launch(
    Kernel.layer.pipe(
      Layer.provide(Layer.succeed(Kernel.Rpc.TransportCaller, Kernel.Rpc.localUser)),
      Layer.provide(
        Layer.succeed(Kernel.MachineIdentity.MachineIdentity, {
          id: Schema.decodeSync(MachineId)(key.id),
        }),
      ),
      Layer.provide(Layer.succeed(Kernel.Devices.DevicesConfig, { file: paths.devices })),
      Layer.provide(NodeRemoteListener.layer(key)),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(serialization),
      Layer.provide(
        NodeSocketServer.layer({ path: paths.socket }).pipe(
          Layer.tap(() => Effect.logInfo(`Kernel listening on ${paths.socket}`)),
        ),
      ),
      Layer.provide(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
      Layer.provide(
        Layer.succeed(Kernel.ExtensionHost.ExtensionHostConfig, {
          sources: [
            { source: "builtin", directory: paths.builtinExtensions },
            { source: "space", directory: paths.spaceExtensions },
          ],
          typechecker: NodeExtensionLoader.typechecker(),
          dataDirectory: paths.spaceData,
        }),
      ),
      Layer.provide(NodeExtensionLoader.layer(paths.builtinExtensions)),
      Layer.provide(SqliteClient.layer({ filename: paths.database })),
      Layer.provide(
        Layer.succeed(Kernel.Settings.SettingsConfig, {
          layers: [
            { layer: "user", file: paths.userSettings, secrets: paths.userSecrets },
            { layer: "space", file: paths.spaceSettings, secrets: paths.spaceSecrets },
          ],
        }),
      ),
      Layer.provide(FileSecretStore.layer),
      Layer.provide(RecursiveWatch.layer),
    ),
  );
}).pipe(Effect.provide(NodeServices.layer));
