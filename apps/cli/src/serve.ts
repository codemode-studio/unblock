import * as NodeFS from "node:fs";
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

import * as FileSecretStore from "./file-secret-store.ts";
import * as Identity from "./identity.ts";
import { fileLogger, type Level, toLogLevel } from "./log-file.ts";
import * as NodeExtensionLoader from "./node-extension-loader.ts";
import * as NodeRemoteDialer from "./node-remote-dialer.ts";
import * as NodeRemoteListener from "./node-remote-listener.ts";
import { resolvePaths, runDirectoryExists, socketFits } from "./paths.ts";
import * as RecursiveWatch from "./recursive-watch.ts";
import { isListening, KernelAlreadyRunning, LOG_FILE_ENV, READY } from "./serving.ts";

const KERNEL_SOCKET = /^[0-9a-f]{16}\.sock$/;
const SWEPT_MOST = 256;
const STARTING_GRACE_MS = 10_000;

const refused = (socket: string) =>
  new Promise<boolean>((resolve) => {
    const connection = NodeNet.connect(socket);
    const settle = (dead: boolean) => {
      connection.destroy();
      resolve(dead);
    };
    connection.once("connect", () => settle(false));
    connection.once("error", (error: NodeJS.ErrnoException) =>
      settle(error.code === "ECONNREFUSED"),
    );
    connection.setTimeout(1_000, () => settle(false));
  });

const removeIfDead = async (socket: string) => {
  const before = await NodeFS.promises.lstat(socket).catch(() => undefined);
  if (before === undefined || !before.isSocket()) return false;
  if (Date.now() - before.mtimeMs < STARTING_GRACE_MS || !(await refused(socket))) return false;
  const after = await NodeFS.promises.lstat(socket).catch(() => undefined);
  if (after?.ino !== before.ino || after.dev !== before.dev) return false;
  return NodeFS.promises.unlink(socket).then(
    () => true,
    () => false,
  );
};

const removeDeadSockets = (paths: ReturnType<typeof resolvePaths>) =>
  Effect.promise(async () => {
    const names = await NodeFS.promises.readdir(paths.runDirectory).catch(() => []);
    const sockets = names
      .filter((name) => KERNEL_SOCKET.test(name))
      .map((name) => NodePath.join(paths.runDirectory, name))
      .filter((socket) => socket !== paths.socket)
      .slice(0, SWEPT_MOST);
    const removed = await Promise.all(sockets.map(removeIfDead));
    return removed.filter(Boolean).length;
  }).pipe(
    Effect.flatMap((removed) =>
      removed === 0
        ? Effect.void
        : Effect.logDebug("Removed dead kernels' sockets").pipe(Effect.annotateLogs({ removed })),
    ),
  );

/** A kernel that died without closing leaves its socket file behind. */
const claimSocket = Effect.fnUntraced(function* (paths: ReturnType<typeof resolvePaths>) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(paths.runDirectory, { recursive: true, mode: 0o700 });
  yield* runDirectoryExists(paths.runDirectory);
  yield* socketFits(paths.socket);
  if (yield* isListening(paths.socket)) {
    return yield* new KernelAlreadyRunning({ socket: paths.socket });
  }
  yield* fs.remove(paths.socket, { force: true });
  yield* removeDeadSockets(paths);
});

const clientWentAway = (defect: unknown) => {
  if (!Socket.isSocketError(defect)) return undefined;
  const { reason } = defect;
  if (reason._tag !== "SocketReadError" && reason._tag !== "SocketWriteError") return undefined;
  const code = Predicate.hasProperty(reason.cause, "code") ? reason.cause.code : undefined;
  return code === "ECONNRESET" || code === "EPIPE" ? code : undefined;
};

const localSocketServer = (path: string) =>
  Layer.effect(
    SocketServer.SocketServer,
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.make({ path });
      yield* Effect.logInfo(`Kernel listening on ${path}`);
      return SocketServer.SocketServer.of({
        ...server,
        run: (handler) =>
          server.run((socket) =>
            handler(socket).pipe(
              Effect.as("closed"),
              Effect.catchDefect((defect) => {
                const code = clientWentAway(defect);
                return code === undefined ? Effect.die(defect) : Effect.succeed(code);
              }),
              Effect.flatMap((reason) =>
                Effect.logDebug("Local connection ended").pipe(Effect.annotateLogs({ reason })),
              ),
            ),
          ),
      });
    }),
  );

/** Closes the home to other local users when this user owns it: it holds the threads database. */
const ownHomeClosed = (home: string) =>
  Effect.sync(() => {
    const info = NodeFS.statSync(home);
    if (info.uid === process.getuid?.() && (info.mode & 0o077) !== 0) {
      NodeFS.chmodSync(home, info.mode & 0o700);
    }
  });

/**
 * Runs the kernel until it is asked to stop, through `kernel.stop` or a
 * signal; both close the same scope, so extensions unload in order. The
 * socket is opened first and closed last, so a kernel that stopped
 * answering has finished stopping.
 */
export const serve = (options: { readonly version: string; readonly level: Level }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(resolvePaths().home, { recursive: true, mode: 0o700 });
    const paths = resolvePaths();
    yield* ownHomeClosed(paths.home);
    yield* claimSocket(paths);
    yield* fs.makeDirectory(NodePath.dirname(paths.database), { recursive: true });
    yield* NodeExtensionLoader.linkHostPackages(paths.spacePackages, paths.builtinExtensions);
    const key = yield* Identity.load(paths.kernelKey);
    const stopping = yield* Deferred.make<void>();
    const startedAt = Date.now();

    const kernel = Kernel.layer.pipe(
      Layer.provide(Layer.succeed(Kernel.Rpc.TransportCaller, Kernel.Rpc.localUser)),
      Layer.provide(
        Layer.succeed(Kernel.KernelProcess.KernelProcess, {
          info: Effect.succeed({ version: options.version, pid: process.pid, startedAt }),
          stop: Deferred.succeed(stopping, undefined).pipe(Effect.asVoid),
        }),
      ),
      Layer.provide(
        Layer.succeed(Kernel.MachineIdentity.MachineIdentity, {
          id: Schema.decodeSync(MachineId)(key.id),
        }),
      ),
      Layer.provide(Layer.succeed(Kernel.Devices.DevicesConfig, { file: paths.devices })),
      Layer.provide(Layer.succeed(Kernel.Links.LinksConfig, { file: paths.links })),
      Layer.provide(NodeRemoteListener.layer(key)),
      Layer.provide(NodeRemoteDialer.layer(key)),
      Layer.provide(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
      Layer.provide(
        Layer.succeed(Kernel.ExtensionHost.ExtensionHostConfig, {
          sources: [
            { source: "builtin", directory: paths.builtinExtensions },
            { source: "space", directory: paths.spaceExtensions },
          ],
          typechecker: NodeExtensionLoader.typechecker(),
          dataDirectory: paths.spaceData,
          home: paths.home,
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
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(serialization),
      Layer.provide(localSocketServer(paths.socket)),
    );

    yield* Effect.gen(function* () {
      yield* Layer.build(kernel);
      if (process.send !== undefined) {
        process.send(READY);
        process.disconnect();
      }
      yield* Deferred.await(stopping);
      yield* Effect.logInfo("Kernel stopping");
    }).pipe(Effect.scoped);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(References.MinimumLogLevel, toLogLevel(options.level)),
    Effect.provide(
      Layer.unwrap(
        Effect.sync(() => {
          const file = process.env[LOG_FILE_ENV];
          if (file !== undefined && file !== "") return Logger.layer([fileLogger(file)]);
          return process.stdout.isTTY ? Layer.empty : Logger.layer([Logger.consoleLogFmt]);
        }),
      ),
    ),
  );
