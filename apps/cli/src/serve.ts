import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { ExtensionId } from "@unblock/contracts/extension";
import { MachineId } from "@unblock/contracts/machine";
import { serialization } from "@unblock/contracts/rpc";
import { type SettingLayer, SettingsUnavailable } from "@unblock/contracts/setting";
import * as Kernel from "@unblock/kernel";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcServer from "effect/rpc/RpcServer";

import * as FileSecretStore from "./file-secret-store.ts";
import { DEFAULT_SPACE, InvalidSpaceId, isSpaceId, SPACE_ENV } from "./home.ts";
import * as Identity from "./identity.ts";
import * as LocalSocketServer from "./local-socket-server.ts";
import { fileLogger, type Level, toLogLevel } from "./log-file.ts";
import * as NodeExtensionLoader from "./node-extension-loader.ts";
import * as NodeRemoteDialer from "./node-remote-dialer.ts";
import * as NodeRemoteListener from "./node-remote-listener.ts";
import { resolvePaths, runDirectoryExists, socketFits, spacesIn } from "./paths.ts";
import * as RecursiveWatch from "./recursive-watch.ts";
import * as StallWatchdog from "./stall-watchdog.ts";
import {
  acquireSpaceLock,
  spaceExists,
  SpaceNotFound,
  userSettingsLockPath,
  withExclusiveFileLock,
} from "./space-lock.ts";
import {
  gaveUp,
  isListening,
  KernelAlreadyRunning,
  LOG_FILE_ENV,
  READY,
  STOP_LIMIT_MS,
} from "./serving.ts";

const KERNEL_SOCKET = /^[0-9a-f]{16}\.sock$/;
const SWEPT_MOST = 256;
const STARTING_GRACE_MS = 10_000;

const REQUIRED_EXTENSIONS: ReadonlyArray<ExtensionId> = [
  "events",
  "extensions",
  "machines",
  "settings",
  "shortcuts",
  "spaces",
  "themes",
  "threads",
  "updater",
].map((id) => ExtensionId.make(id));

const BUILTIN_DEPENDENCIES: Readonly<Record<string, ReadonlyArray<ExtensionId>>> = {
  threads: [ExtensionId.make("git"), ExtensionId.make("projects")],
  projects: [ExtensionId.make("git")],
  "agent-acp": [ExtensionId.make("threads")],
  "agent-antigravity": [ExtensionId.make("threads")],
  "agent-claude": [ExtensionId.make("threads")],
  "agent-codex": [ExtensionId.make("threads")],
  "agent-grok": [ExtensionId.make("threads")],
  terminal: [ExtensionId.make("threads")],
  "mcp-servers": [ExtensionId.make("threads")],
  import: [ExtensionId.make("threads"), ExtensionId.make("projects")],
  automations: [ExtensionId.make("threads"), ExtensionId.make("projects")],
  workflows: [ExtensionId.make("threads"), ExtensionId.make("projects")],
  bots: [ExtensionId.make("threads"), ExtensionId.make("projects")],
  inbox: [ExtensionId.make("threads")],
  "source-control": [ExtensionId.make("git"), ExtensionId.make("threads")],
  github: [ExtensionId.make("source-control")],
  tailscale: [ExtensionId.make("machines")],
  boat: [ExtensionId.make("ssh")],
  x86sim: [ExtensionId.make("device")],
  simlock: [ExtensionId.make("device")],
  "expo-simulators": [ExtensionId.make("device"), ExtensionId.make("threads")],
};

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

/** Closes the home to other local users when this user owns it: it holds the threads database. */
const ownHomeClosed = (home: string) =>
  Effect.sync(() => {
    const info = NodeFS.statSync(home);
    if (info.uid === process.getuid?.() && (info.mode & 0o077) !== 0) {
      NodeFS.chmodSync(home, info.mode & 0o700);
    }
  });

/**
 * Makes a stop that has run for `STOP_LIMIT_MS`, or that a second signal
 * cuts short, log one error naming the extensions still unloading and exit
 * with code 1. It is a plain timer and listener, so nothing a stuck stop
 * waits on can hold it, and the log's exit handler writes the line out
 * before the process ends.
 */
const giveUpOnStop = (
  socket: string,
  logLine: (line: string) => void,
  unloading: () => ReadonlyArray<string>,
) => {
  const began = Date.now();
  const giveUp = () => {
    logLine(gaveUp(Date.now() - began, unloading()));
    try {
      NodeFS.unlinkSync(socket);
    } catch {}
    process.exit(1);
  };
  setTimeout(giveUp, STOP_LIMIT_MS).unref();
  process.once("SIGTERM", giveUp);
  process.once("SIGINT", giveUp);
};

/**
 * Stops the HTTP server and closes every connection to it once the kernel
 * above it has stopped. `close` alone closes only the connections idle at
 * that moment, and a client that keeps sending on one that was busy keeps
 * the server waiting for it forever.
 */
const httpConnectionsClosed = (server: NodeHttp.Server) =>
  Layer.effectDiscard(
    Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (server.listening) server.close();
        server.closeAllConnections();
      }),
    ),
  );

export { SpaceNotFound };

const watchUserSettings = (fs: FileSystem.FileSystem, home: string): Stream.Stream<SettingLayer> =>
  fs.watch(home).pipe(
    Stream.filter(({ path }) => path === "settings.json" || path === "spaces.json"),
    Stream.map(() => "user" as const),
    Stream.catch(() => Stream.empty),
  );

/**
 * Runs the kernel until it is asked to stop, through `kernel.stop` or a
 * signal; both close the same scope, so extensions unload in order. The
 * socket is opened first and closed last, so a kernel that stopped
 * answering has finished stopping.
 */
export const serve = (options: {
  readonly version: string;
  readonly level: Level;
  readonly space?: string | undefined;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const initial = resolvePaths(options.space);
    if (!isSpaceId(initial.space)) return yield* new InvalidSpaceId({ space: initial.space });
    yield* fs.makeDirectory(initial.home, { recursive: true, mode: 0o700 });
    const paths = resolvePaths(options.space);
    yield* ownHomeClosed(paths.home);
    process.env[SPACE_ENV] = paths.space;
    if (yield* isListening(paths.socket)) {
      return yield* new KernelAlreadyRunning({ socket: paths.socket });
    }
    yield* acquireSpaceLock(paths.home, paths.space, paths.socket);
    if (!spaceExists(paths)) {
      return yield* new SpaceNotFound({ space: paths.space, home: paths.home });
    }
    yield* fs.makeDirectory(paths.spaceDir, { recursive: true, mode: 0o700 });
    yield* claimSocket(paths);
    yield* fs.makeDirectory(NodePath.dirname(paths.database), { recursive: true });
    yield* NodeExtensionLoader.linkHostPackages(paths.spacePackages, paths.builtinExtensions);
    yield* NodeExtensionLoader.declareEsModules(paths.spaceDir);
    const key = yield* Identity.load(paths.kernelKey);
    const stopping = yield* Deferred.make<void>();
    const startedAt = Date.now();
    const local = LocalSocketServer.make(paths.socket);
    const httpServer = NodeHttp.createServer();
    const WorkerWatch =
      process.platform === "darwin"
        ? yield* Effect.promise(() => import("./worker-watch.ts"))
        : undefined;

    const previousStall = StallWatchdog.readStallReport(paths.stallReport);
    if (previousStall !== undefined) {
      const who =
        previousStall.extension === undefined
          ? "an unknown source"
          : previousStall.stage === undefined
            ? `${previousStall.source ?? "space"} extension ${previousStall.extension}`
            : `${previousStall.source ?? "space"} extension ${previousStall.extension} (${previousStall.stage})`;
      yield* Effect.logWarning(
        `Previous kernel was stopped after blocking for ${previousStall.seconds} seconds (${who}).`,
      ).pipe(
        Effect.annotateLogs({
          ...(previousStall.extension === undefined ? {} : { extension: previousStall.extension }),
          ...(previousStall.source === undefined ? {} : { source: previousStall.source }),
          ...(previousStall.stage === undefined ? {} : { stage: previousStall.stage }),
        }),
      );
    }
    const disableAtStart =
      previousStall?.extension === undefined
        ? undefined
        : {
            id: previousStall.extension,
            reason: StallWatchdog.stallDisableReason(previousStall),
          };

    yield* Effect.gen(function* () {
      const watchdog = yield* StallWatchdog.start({
        reportFile: paths.stallReport,
        logFile: process.env[LOG_FILE_ENV],
        spaceExtensionsDir: paths.spaceExtensions,
        builtinExtensionsDir: paths.builtinExtensions,
      });

      const kernel = Kernel.layer.pipe(
        Layer.provide(Layer.succeed(Kernel.Rpc.TransportCaller, Kernel.Rpc.localUser)),
        Layer.provide(
          Layer.succeed(Kernel.KernelProcess.KernelProcess, {
            info: Effect.sync(() => ({
              version: options.version,
              mcp: {
                listening: httpServer.listening,
                version: Kernel.McpTools.server.version,
                protocols: Kernel.McpTools.server.protocols.map((p) => p.protocolVersion),
              },
              pid: process.pid,
              startedAt,
              ...(process.env.UNBLOCK_TEST_KERNEL === "1" ? { testKernel: true } : {}),
            })),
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
        Layer.provide(
          httpConnectionsClosed(httpServer).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(() => httpServer, {
                host: "127.0.0.1",
                port: 0,
                disablePreemptiveShutdown: true,
              }),
            ),
          ),
        ),
        Layer.provide(
          Layer.succeed(Kernel.ExtensionHost.ExtensionHostConfig, {
            sources: [
              {
                source: "builtin",
                directory: paths.builtinExtensions,
                loadedOnce: NodeFS.existsSync(paths.release),
              },
              { source: "space", directory: paths.spaceExtensions },
            ],
            typechecker: NodeExtensionLoader.typechecker(),
            dataDirectory: paths.spaceData,
            home: paths.home,
            required: REQUIRED_EXTENSIONS,
            dependencies: BUILTIN_DEPENDENCIES,
            ...(WorkerWatch === undefined
              ? {}
              : {
                  watcher: (directory, wanted) =>
                    WorkerWatch.watch(directory, { ...wanted, delivering: true }),
                }),
            ...(watchdog === undefined ? {} : { stage: watchdog.stage }),
            ...(disableAtStart === undefined ? {} : { disableAtStart }),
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
            withLayerLock: (layer, effect) =>
              layer === "user"
                ? withExclusiveFileLock(userSettingsLockPath(paths.home), 5_000, effect).pipe(
                    Effect.mapError((error) =>
                      typeof error === "string"
                        ? new SettingsUnavailable({
                            reason: `${paths.userSettings} could not be locked: ${error}`,
                          })
                        : error,
                    ),
                  )
                : effect,
            externalChanges: watchUserSettings(fs, paths.home),
            isOnlySpace: Effect.sync(
              () => paths.space === DEFAULT_SPACE && spacesIn(paths.home).size === 1,
            ),
          }),
        ),
        Layer.provide(FileSecretStore.layer),
        Layer.provide(RecursiveWatch.layer),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(serialization),
        Layer.provide(local.layer),
      );

      const built = yield* Layer.build(kernel);
      StallWatchdog.removeStallReport(paths.stallReport);
      const host = Context.get(built, Kernel.ExtensionHost.ExtensionHost);
      const start = Context.get(built, Kernel.Start.Start);
      const logging = yield* Effect.context<never>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          giveUpOnStop(
            paths.socket,
            (line) => Effect.runSyncWith(logging)(Effect.logError(line)),
            () => Effect.runSync(host.unloading),
          );
          local.dropStalled();
        }),
      );
      const started = yield* Effect.raceFirst(
        Effect.as(Effect.exit(start.started), true),
        Effect.as(Deferred.await(stopping), false),
      );
      if (started && process.send !== undefined) {
        process.send(READY);
        process.disconnect();
      }
      yield* Deferred.await(stopping).pipe(
        Effect.onInterrupt(() => Effect.logInfo("Kernel stopping on a signal")),
      );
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
