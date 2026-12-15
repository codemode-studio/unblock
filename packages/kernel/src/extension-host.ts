import {
  type ExtensionEvent,
  ExtensionId,
  ExtensionManifest,
  type ExtensionSource,
  type ExtensionStatus,
} from "@unblock/contracts/extension";
import {
  Calls,
  Credentials,
  DataDirectory,
  type Extension,
  ExtensionContext,
  Extensions,
  KernelHome,
  Machine,
  Registry,
  Secrets,
  Setting,
  Store,
} from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BoundedSpawner from "./bounded-spawner.ts";
import * as KernelCalls from "./calls.ts";
import { Commands } from "./commands.ts";
import { Credentials as KernelCredentials } from "./credentials.ts";
import { Devices } from "./devices.ts";
import { ExtensionLoadError, ExtensionLoader } from "./extension-loader.ts";
import { Links } from "./links.ts";
import * as KernelRegistry from "./registry.ts";
import { Settings } from "./settings.ts";
import * as Start from "./start.ts";
import { memory, Store as KernelStore } from "./store.ts";
import { Streams } from "./streams.ts";

export interface ExtensionSourceDirectory {
  readonly source: ExtensionSource;
  readonly directory: string;
}

export class ExtensionHostConfig extends Context.Service<
  ExtensionHostConfig,
  {
    /** Later sources win: an extension in one replaces the same id in an earlier one. */
    readonly sources: ReadonlyArray<ExtensionSourceDirectory>;
    /** Where each extension's `DataDirectory` is made, in a folder named after its id. */
    readonly dataDirectory: string;
    /** The kernel's home, given to extensions as `KernelHome`. */
    readonly home: string;
    /** How `Extensions.typechecker` runs the TypeScript compiler. */
    readonly typechecker: { readonly command: string; readonly args: ReadonlyArray<string> };
    /**
     * Watches a source folder in place of the file system's watcher. The host
     * does not wait for it to be ready before the first scan, and scans again
     * once it is.
     */
    readonly watcher?: (
      directory: string,
      options: FileSystem.WatchOptions,
    ) => Stream.Stream<FileSystem.WatchEvent, PlatformError.PlatformError>;
  }
>()("unblock/kernel/ExtensionHostConfig") {}

export class ExtensionHost extends Context.Service<
  ExtensionHost,
  {
    readonly list: Effect.Effect<ReadonlyArray<ExtensionStatus>>;
    /** A snapshot of every extension, then each change. Nothing is missed in between. */
    readonly watch: Stream.Stream<ExtensionEvent>;
    /** The extensions that started unloading and have not finished. */
    readonly unloading: Effect.Effect<ReadonlyArray<ExtensionId>>;
  }
>()("unblock/kernel/ExtensionHost") {}

interface Active {
  readonly extension: Extension.Extension;
  readonly manifest: ExtensionManifest;
  readonly scope: Scope.Closeable;
}

interface Loaded {
  readonly status: ExtensionStatus;
  readonly active: Active | undefined;
}

const RELOAD_DEBOUNCE = "100 millis";
const TRIAL_LIMIT = "10 seconds";
const SLOW_UNLOAD = "10 seconds";
const WATCH_RESTART_DELAY = 100;
const WATCH_RETRY_LIMIT = 5_000;
const WALK_CONCURRENCY = 16;
const isExtensionId = Schema.is(ExtensionId);
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));

const isIgnored = (name: string, source: ExtensionSource, topLevel: boolean) =>
  name === "node_modules" ||
  name.startsWith(".") ||
  (source === "builtin" && topLevel && name === "views");

const extensionChangedBy = (source: ExtensionSource, [id, ...inside]: ReadonlyArray<string>) =>
  inside.some((name, index) => isIgnored(name, source, index === 0)) ? undefined : id;

const deactivate = (active: Active | undefined) =>
  active === undefined ? Effect.void : Scope.close(active.scope, Exit.void);

const logStatus = ({ id, source, state, generation, version, error }: ExtensionStatus) =>
  (error === undefined
    ? Effect.logDebug(generation > 1 ? "Extension reloaded" : "Extension loaded")
    : Effect.logWarning(
        state === "active"
          ? `Extension ${id} kept its last good version: ${error}`
          : `Extension ${id} failed to load: ${error}`,
      )
  ).pipe(
    Effect.annotateLogs({
      extension: id,
      source,
      generation,
      ...(version === undefined ? {} : { version }),
    }),
  );

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const loader = yield* ExtensionLoader;
  const registry = yield* Registry;
  const store = yield* KernelStore;
  const settings = yield* Settings;
  const credentials = yield* KernelCredentials;
  const devices = yield* Devices;
  const links = yield* Links;
  const commands = yield* Commands;
  const streams = yield* Streams;
  const start = yield* Start.Start;
  const spawner = BoundedSpawner.bounded(yield* ChildProcessSpawner.ChildProcessSpawner);
  const { sources, typechecker, dataDirectory, home, watcher } = yield* ExtensionHostConfig;
  const hostScope = yield* Effect.scope;
  const extensionsScope = yield* Scope.fork(hostScope);

  const loaded = new Map<ExtensionId, Loaded>();
  const filesAtLoad = new Map<ExtensionId, string | undefined>();
  let loads = 0;
  const changes = yield* PubSub.unbounded<ExtensionEvent>();
  const oneAtATime = yield* Semaphore.make(1);
  const walking = yield* Semaphore.make(WALK_CONCURRENCY);
  const loadedAtStart = yield* Deferred.make<void>();

  const isDirectory = (directory: string) =>
    fs.stat(directory).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.catch(() => Effect.succeed(false)),
    );

  const locate = Effect.fnUntraced(function* (id: ExtensionId) {
    for (const { source, directory } of sources.toReversed()) {
      const root = path.join(directory, id);
      if (yield* isDirectory(root)) return { source, root };
    }
    return undefined;
  });

  /**
   * Each of an extension's own files with its size, time and inode, as one
   * string. Undefined, which equals no other, when a file changed in the
   * millisecond the walk began or later, since a write after it in that
   * millisecond could leave all three the same.
   */
  const filesOf = Effect.fnUntraced(function* (root: string, source: ExtensionSource) {
    const began = yield* Clock.currentTimeMillis;
    let racy = false;
    const walk = (directory: string): Effect.Effect<ReadonlyArray<string>> =>
      walking.withPermit(fs.readDirectoryEntries(directory)).pipe(
        Effect.catch(() => Effect.succeed([])),
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries.filter((entry) => !isIgnored(entry.name, source, directory === root)),
            (entry) => {
              const file = path.join(directory, entry.name);
              if (entry.type === "Directory") return walk(file);
              return walking.withPermit(fs.stat(file)).pipe(
                Effect.flatMap(({ type, size, mtime, ino }) => {
                  if (entry.type === "Unknown" && type === "Directory") return walk(file);
                  const time = Option.getOrUndefined(mtime)?.getTime();
                  if (time !== undefined && time >= began) racy = true;
                  return Effect.succeed([
                    `${path.relative(root, file)} ${size} ${time} ${Option.getOrUndefined(ino)}`,
                  ]);
                }),
                Effect.catch(() => Effect.succeed([])),
              );
            },
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map((lists) => lists.flat()),
      );
    const files = yield* walk(root);
    return racy ? undefined : `${root}\n${files.toSorted().join("\n")}`;
  });

  type PreloadedCandidate = Result.Result<
    { readonly manifest: ExtensionManifest; readonly extension: Extension.Extension },
    ExtensionLoadError
  >;
  type PreloadedStart = {
    readonly root: string;
    readonly files: string | undefined;
    readonly candidate: PreloadedCandidate;
  };
  const preloadedAtStart = new Map<ExtensionId, Fiber.Fiber<PreloadedStart | undefined>>();

  const loadCandidate = (root: string) =>
    readManifest(root).pipe(
      Effect.flatMap((manifest) =>
        load(root, manifest).pipe(Effect.map((extension) => ({ manifest, extension }))),
      ),
      Effect.catchDefect((defect) =>
        Effect.fail(
          new ExtensionLoadError({ reason: `Loading crashed: ${Cause.pretty(Cause.die(defect))}` }),
        ),
      ),
      Effect.result,
    );

  const entryOf = (root: string, manifest: ExtensionManifest) =>
    path.resolve(root, manifest.entry ?? "src/index.ts");

  const readManifest = (root: string) =>
    fs.readFileString(path.join(root, "extension.json")).pipe(
      Effect.mapError(() => new ExtensionLoadError({ reason: "extension.json is missing." })),
      Effect.flatMap((text) =>
        decodeManifest(text).pipe(
          Effect.mapError(
            (error) => new ExtensionLoadError({ reason: `extension.json is invalid: ${error}` }),
          ),
        ),
      ),
      Effect.filterOrFail(
        (manifest) => entryOf(root, manifest).startsWith(`${root}${path.sep}`),
        () =>
          new ExtensionLoadError({
            reason:
              "extension.json is invalid: its entry must be a file inside the extension's folder.",
          }),
      ),
    );

  const load = (root: string, manifest: ExtensionManifest) =>
    loader.load({ root, entry: entryOf(root, manifest), attempt: ++loads });

  const live = Effect.fnUntraced(function* (id: ExtensionId, manifest: ExtensionManifest) {
    const data = path.join(dataDirectory, id);
    yield* fs.makeDirectory(data, { recursive: true });
    return {
      registry: KernelRegistry.forExtension(registry, id),
      storage: store.forExtension(id),
      settings: settings.forExtension({ id, manifest }),
      secrets: settings.secretsFor({ id, manifest }, true),
      credentials: credentials.forExtension({ id, manifest }),
      machine: devices.forExtension({ id, manifest }),
      links: links.forExtension({ id, manifest }),
      calls: KernelCalls.forExtension({ id, manifest }, commands, streams),
      data,
    };
  });

  /** Runs `activation` with its services. It cannot try an activation until it has finished. */
  const withServices = (
    id: ExtensionId,
    manifest: ExtensionManifest,
    services: Effect.Success<ReturnType<typeof live>>,
    activation: Extension.Extension["activate"],
  ) =>
    Effect.suspend(() => {
      let activating = true;
      const whileActivating: Extensions.Extensions["Service"] = {
        ...extensions,
        tryActivate: (other) =>
          activating
            ? Effect.fail(
                new Extensions.ActivationFailed({
                  id: other,
                  reason: `${id} tried to activate ${other} while activating. Try it from a command instead.`,
                }),
              )
            : extensions.tryActivate(other),
      };
      return activation.pipe(
        Effect.provideService(ExtensionContext, { id, manifest }),
        Effect.provideService(Registry, services.registry),
        Effect.provideService(Store.Storage, services.storage),
        Effect.provideService(Setting.Settings, services.settings),
        Effect.provideService(Secrets.Secrets, services.secrets),
        Effect.provideService(Credentials.Credentials, services.credentials),
        Effect.provideService(Machine.Machine, services.machine),
        Effect.provideService(Machine.Links, services.links),
        Effect.provideService(Calls.Calls, services.calls),
        Effect.provideService(DataDirectory, { path: services.data }),
        Effect.provideService(KernelHome, { path: home }),
        Effect.provideService(Extensions.Extensions, whileActivating),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.ensuring(
          Effect.sync(() => {
            activating = false;
          }),
        ),
      );
    });

  /**
   * The scope an extension's registrations go in, inside one the host closes:
   * closing that says in the log when the extension starts and finishes
   * unloading, and warns when it is slow, counting what the extension added
   * to its scope after it activated.
   */
  const unloading = new Set<ExtensionId>();
  const extensionScopes = Effect.fnUntraced(function* (id: ExtensionId) {
    const outer = yield* Scope.fork(extensionsScope);
    const inner = yield* Scope.fork(outer);
    yield* Scope.addFinalizerExit(outer, (exit) =>
      Effect.gen(function* () {
        yield* Effect.logDebug("Unloading extension");
        unloading.add(id);
        const slow = yield* Effect.logWarning(
          `Extension ${id} has been unloading for ${SLOW_UNLOAD}.`,
        ).pipe(Effect.delay(SLOW_UNLOAD), Effect.forkDetach({ startImmediately: true }));
        yield* Scope.close(inner, exit);
        yield* Fiber.interrupt(slow);
        unloading.delete(id);
        yield* Effect.logDebug("Extension unloaded");
      }).pipe(Effect.annotateLogs({ extension: id })),
    );
    return { outer, inner };
  });

  const activate = Effect.fnUntraced(function* (
    id: ExtensionId,
    manifest: ExtensionManifest,
    extension: Extension.Extension,
  ) {
    const { outer, inner } = yield* extensionScopes(id);
    const exit = yield* live(id, manifest).pipe(
      Effect.flatMap((services) => withServices(id, manifest, services, extension.activate)),
      Scope.provide(inner),
      Effect.exit,
    );
    if (Exit.isSuccess(exit)) return { scope: outer };
    yield* Scope.close(outer, exit);
    return { reason: `Activation failed: ${Cause.pretty(exit.cause)}` };
  });

  const publish = (id: ExtensionId, next: Loaded) =>
    Effect.sync(() => loaded.set(id, next)).pipe(
      Effect.andThen(logStatus(next.status)),
      Effect.andThen(PubSub.publish(changes, { _tag: "Updated", status: next.status })),
    );

  const reload = Effect.fnUntraced(function* (
    id: ExtensionId,
    current: Loaded | undefined,
    location: { source: ExtensionSource; root: string },
    preloaded?: PreloadedCandidate,
  ) {
    const previous = current?.active;
    const place = { id, source: location.source, path: location.root };

    // The last good version stays active when a newer one cannot replace it.
    const keepPrevious = (reason: string, active: Active | undefined) =>
      publish(id, {
        active,
        status:
          active === undefined
            ? { ...place, state: "failed", generation: 0, error: reason }
            : {
                ...place,
                state: "active",
                generation: current?.status.generation ?? 0,
                name: active.manifest.name,
                version: active.manifest.version,
                error: reason,
              },
      });

    const candidate = preloaded ?? (yield* loadCandidate(location.root));
    if (candidate._tag === "Failure") {
      return yield* keepPrevious(candidate.failure.reason, previous);
    }

    yield* deactivate(previous);
    const { manifest, extension } = candidate.success;
    const activation = yield* activate(id, manifest, extension);

    if ("scope" in activation) {
      return yield* publish(id, {
        active: { extension, manifest, scope: activation.scope },
        status: {
          ...place,
          state: "active",
          generation: (current?.status.generation ?? 0) + 1,
          name: manifest.name,
          version: manifest.version,
        },
      });
    }

    if (previous === undefined) return yield* keepPrevious(activation.reason, undefined);
    const restored = yield* activate(id, previous.manifest, previous.extension);
    return yield* keepPrevious(
      activation.reason,
      "scope" in restored ? { ...previous, scope: restored.scope } : undefined,
    );
  });

  /** Loads, reloads or removes an extension as its folder now is, and says whether it did. */
  const sync = Effect.fnUntraced(function* (id: ExtensionId, atStart = false) {
    const current = loaded.get(id);
    const location = yield* locate(id);

    if (location === undefined) {
      if (current === undefined) return false;
      yield* deactivate(current.active);
      loaded.delete(id);
      filesAtLoad.delete(id);
      yield* Effect.logDebug("Extension removed").pipe(Effect.annotateLogs({ extension: id }));
      yield* PubSub.publish(changes, { _tag: "Removed", id });
      return true;
    }

    const preloadFiber = atStart && current === undefined ? preloadedAtStart.get(id) : undefined;
    if (preloadFiber !== undefined) preloadedAtStart.delete(id);
    const preloaded = preloadFiber === undefined ? undefined : yield* Fiber.join(preloadFiber);
    const usablePreload =
      preloaded !== undefined && preloaded.root === location.root ? preloaded : undefined;
    const files =
      usablePreload !== undefined
        ? usablePreload.files
        : yield* filesOf(location.root, location.source);
    if (current !== undefined && files !== undefined && filesAtLoad.get(id) === files) {
      return false;
    }
    filesAtLoad.set(id, files);
    yield* reload(id, current, location, usablePreload?.candidate);
    return true;
  });

  const syncQueued = (id: ExtensionId, atStart = false) =>
    oneAtATime.withPermit(
      sync(id, atStart).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && !exit.value ? Effect.void : settings.extensionChanged(id),
        ),
      ),
    );

  const statuses = Effect.sync(() => [...loaded.values()].map((entry) => entry.status));

  const tryActivate = (id: string) =>
    Effect.gen(function* () {
      const notFound = new ExtensionLoadError({ reason: `No extension named ${id}.` });
      if (!isExtensionId(id)) return yield* notFound;
      const location = yield* locate(id);
      if (location === undefined) return yield* notFound;
      const manifest = yield* readManifest(location.root);
      const extension = yield* load(location.root, manifest);
      const trial = KernelRegistry.make();
      const trialSettings = (yield* settings.forTrial(trial))({ id, manifest });
      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(dataDirectory, { recursive: true });
        const data = yield* fs.makeTempDirectoryScoped({
          directory: dataDirectory,
          prefix: ".trial-",
        });
        const services = {
          registry: KernelRegistry.forExtension(trial, id),
          storage: memory(),
          settings: trialSettings,
          secrets: settings.secretsFor({ id, manifest }, false),
          credentials: credentials.forTrial({ id, manifest }),
          machine: devices.forTrial({ id, manifest }),
          links: links.forTrial({ id, manifest }),
          calls: KernelCalls.forTrial({ id }),
          data,
        };
        yield* withServices(id, manifest, services, extension.activate);
      }).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.fail(
            new ExtensionLoadError({ reason: `Activation failed: ${Cause.pretty(cause)}` }),
          ),
        ),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: TRIAL_LIMIT,
        orElse: () =>
          Effect.fail(
            new ExtensionLoadError({
              reason: `Activation did not finish within ${TRIAL_LIMIT}.`,
            }),
          ),
      }),
      Effect.mapError((error) => new Extensions.ActivationFailed({ id, reason: error.reason })),
    );

  const extensions: Extensions.Extensions["Service"] = {
    list: statuses,
    sources,
    started: Deferred.await(loadedAtStart),
    tryActivate,
    typechecker,
  };

  const idsIn = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.map((entries) => entries.filter(isExtensionId)),
      Effect.catch(() => Effect.succeed<Array<ExtensionId>>([])),
    );

  const rescan = (directory: string) =>
    Effect.gen(function* () {
      const ids = new Set(yield* idsIn(directory));
      for (const [id, entry] of loaded) {
        if (path.dirname(entry.status.path) === directory) ids.add(id);
      }
      yield* Effect.forEach(ids, (id) => syncQueued(id), { discard: true });
    });

  /**
   * Watches until the watcher fails or closes, and says whether it was ever
   * listening. `afterInstall` runs once it is.
   */
  const watchOnce = (
    { source, directory }: ExtensionSourceDirectory,
    afterInstall: Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const pending = new Set<ExtensionId>();
      const installed = yield* Latch.make();
      let listened = false;
      yield* Effect.forkScoped(Effect.andThen(installed.await, afterInstall));
      const fileEvents = (watcher ?? fs.watch)(directory, {
        recursive: true,
        onReady: () => {
          listened = true;
          installed.openUnsafe();
        },
      });
      const ended = yield* fileEvents.pipe(
        Stream.map((event) =>
          extensionChangedBy(source, path.normalize(event.path).split(path.sep)),
        ),
        Stream.filter(isExtensionId),
        Stream.tap((id) => Effect.sync(() => pending.add(id))),
        Stream.debounce(RELOAD_DEBOUNCE),
        Stream.runForEach(() => {
          const ids = [...pending];
          pending.clear();
          return Effect.forEach(ids, (id) => syncQueued(id), { discard: true });
        }),
        Effect.exit,
      );
      return { listened, cause: Exit.isFailure(ended) ? ended.cause : Cause.empty };
    }).pipe(Effect.scoped);

  /**
   * Resolves once the first watcher is installed, so a scan after it misses
   * nothing, or at once for a given watcher, which reads the directory again
   * after the first loads once it is installed. A stopped watcher is replaced
   * and the directory read again; one that cannot start is retried less and
   * less often, and said once.
   */
  const watch = Effect.fnUntraced(function* (source: ExtensionSourceDirectory) {
    const { directory } = source;
    const started = yield* Latch.make();
    let unwatchable = 0;
    const attempt = (afterInstall: Effect.Effect<void>) =>
      watchOnce(source, afterInstall).pipe(
        Effect.flatMap(({ listened, cause }) => {
          if (listened) {
            unwatchable = 0;
            return Effect.logDebug(`The watcher on ${directory} stopped and will restart.`, cause);
          }
          unwatchable += 1;
          if (unwatchable > 1) return Effect.void;
          const error = Cause.squash(cause);
          return Effect.logWarning(
            `Cannot watch ${directory}, so its extensions will not reload until it can: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      );
    const resumed = Effect.suspend(() =>
      unwatchable === 0
        ? Effect.void
        : Effect.logInfo(`Watching ${directory} for extension changes again.`),
    );
    const afterFirstInstall =
      watcher === undefined
        ? started.open
        : Effect.andThen(Deferred.await(loadedAtStart), rescan(directory));
    yield* attempt(afterFirstInstall).pipe(
      Effect.ensuring(started.open),
      Effect.andThen(
        Effect.forever(
          Effect.suspend(() =>
            Effect.sleep(Math.min(WATCH_RESTART_DELAY * 2 ** unwatchable, WATCH_RETRY_LIMIT)),
          ).pipe(Effect.andThen(attempt(Effect.andThen(resumed, rescan(directory))))),
        ),
      ),
      Effect.forkScoped,
    );
    if (watcher === undefined) yield* started.await;
  });

  for (const { source, directory } of sources) {
    if (source === "space") yield* fs.makeDirectory(directory, { recursive: true });
  }
  const watched = yield* Effect.filter(sources, ({ directory }) => isDirectory(directory));
  for (const source of watched) yield* watch(source);
  const initial = new Set<ExtensionId>();
  for (const { directory } of watched) {
    for (const id of yield* idsIn(directory)) initial.add(id);
  }
  yield* start.expect(initial.size);
  const loadAtStart = (id: ExtensionId) =>
    syncQueued(id, true).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logError("Loading an extension at start failed", cause).pipe(
              Effect.annotateLogs({ extension: id }),
            ),
      ),
      Effect.ensuring(start.loadedOne),
    );
  const preloadOne = (id: ExtensionId) =>
    Effect.flatMap(locate(id), (location) => {
      if (location === undefined) return Effect.succeed(undefined);
      return Effect.flatMap(filesOf(location.root, location.source), (files) =>
        Effect.map(loadCandidate(location.root), (candidate) => ({
          root: location.root,
          files,
          candidate,
        })),
      );
    });
  yield* Effect.gen(function* () {
    for (const id of initial) {
      preloadedAtStart.set(id, yield* Effect.forkScoped(preloadOne(id)));
    }
    yield* Effect.forEach(initial, loadAtStart, { discard: true });
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logError("Loading extensions at start failed", cause),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        preloadedAtStart.clear();
      }),
    ),
    Effect.andThen(Deferred.succeed(loadedAtStart, undefined)),
    Effect.andThen(start.finish),
    Effect.forkIn(hostScope, { startImmediately: true }),
  );

  return ExtensionHost.of({
    list: statuses,
    unloading: Effect.sync(() => [...unloading]),
    watch: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot: ExtensionEvent = { _tag: "Snapshot", extensions: yield* statuses };
        return Stream.concat(Stream.succeed(snapshot), Stream.fromSubscription(subscription));
      }),
    ),
  });
});

/** Loads the extensions found at start in the background; `Start` says when they have. */
export const layerStarting = Layer.effect(ExtensionHost, make);

/** Returns once every extension found at start has loaded, with a `Start` of its own. */
export const layer = Layer.effect(
  ExtensionHost,
  Effect.tap(make, () => Effect.flatMap(Start.Start, (start) => Effect.orDie(start.started))),
).pipe(Layer.provideMerge(Start.layer));
