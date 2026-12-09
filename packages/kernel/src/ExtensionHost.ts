import {
  type ExtensionEvent,
  ExtensionId,
  ExtensionManifest,
  type ExtensionSource,
  type ExtensionStatus,
} from "@ade/contracts/extension";
import { type Extension, ExtensionContext, Registry } from "@ade/sdk";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ExtensionLoadError, ExtensionLoader } from "./ExtensionLoader.ts";

export interface ExtensionSourceDirectory {
  readonly source: ExtensionSource;
  readonly directory: string;
}

export class ExtensionHostConfig extends Context.Service<
  ExtensionHostConfig,
  {
    /** Later sources win: an extension in one replaces the same id in an earlier one. */
    readonly sources: ReadonlyArray<ExtensionSourceDirectory>;
  }
>()("ade/kernel/ExtensionHostConfig") {}

export class ExtensionHost extends Context.Service<
  ExtensionHost,
  {
    readonly list: Effect.Effect<ReadonlyArray<ExtensionStatus>>;
    /** A snapshot of every extension, then each change. Nothing is missed in between. */
    readonly watch: Stream.Stream<ExtensionEvent>;
  }
>()("ade/kernel/ExtensionHost") {}

interface Active {
  readonly extension: Extension.Extension;
  readonly manifest: ExtensionManifest;
  readonly scope: Scope.Closeable;
}

interface Loaded {
  readonly status: ExtensionStatus;
  readonly attempts: number;
  readonly active: Active | undefined;
}

const RELOAD_DEBOUNCE = "100 millis";
const WATCH_RESTART_DELAY = "100 millis";
const isExtensionId = Schema.is(ExtensionId);
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));

const deactivate = (active: Active | undefined) =>
  active === undefined ? Effect.void : Scope.close(active.scope, Exit.void);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const loader = yield* ExtensionLoader;
  const registry = yield* Registry;
  const { sources } = yield* ExtensionHostConfig;
  const hostScope = yield* Effect.scope;

  const loaded = new Map<ExtensionId, Loaded>();
  const changes = yield* PubSub.unbounded<ExtensionEvent>();
  const oneAtATime = yield* Semaphore.make(1);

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
    );

  const activate = Effect.fnUntraced(function* (
    id: ExtensionId,
    manifest: ExtensionManifest,
    extension: Extension.Extension,
  ) {
    const scope = yield* Scope.fork(hostScope);
    const exit = yield* extension.activate.pipe(
      Effect.provideService(ExtensionContext, { id, manifest }),
      Effect.provideService(Registry, registry),
      Scope.provide(scope),
      Effect.exit,
    );
    if (Exit.isSuccess(exit)) return { scope };
    yield* Scope.close(scope, exit);
    return { reason: `Activation failed: ${Cause.pretty(exit.cause)}` };
  });

  const publish = (id: ExtensionId, next: Loaded) =>
    Effect.sync(() => loaded.set(id, next)).pipe(
      Effect.andThen(PubSub.publish(changes, { _tag: "Updated", status: next.status })),
    );

  const sync = Effect.fnUntraced(function* (id: ExtensionId) {
    const current = loaded.get(id);
    const location = yield* locate(id);

    if (location === undefined) {
      if (current === undefined) return;
      yield* deactivate(current.active);
      loaded.delete(id);
      yield* PubSub.publish(changes, { _tag: "Removed", id });
      return;
    }

    const attempts = (current?.attempts ?? 0) + 1;
    const previous = current?.active;
    const place = { id, source: location.source, path: location.root };

    // The last good version stays active when a newer one cannot replace it.
    const keepPrevious = (reason: string, active: Active | undefined) =>
      publish(id, {
        attempts,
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

    const candidate = yield* readManifest(location.root).pipe(
      Effect.flatMap((manifest) =>
        loader
          .load({
            root: location.root,
            entry: path.resolve(location.root, manifest.entry ?? "src/index.ts"),
            attempt: attempts,
          })
          .pipe(Effect.map((extension) => ({ manifest, extension }))),
      ),
      Effect.result,
    );
    if (candidate._tag === "Failure") {
      return yield* keepPrevious(candidate.failure.reason, previous);
    }

    yield* deactivate(previous);
    const { manifest, extension } = candidate.success;
    const activation = yield* activate(id, manifest, extension);

    if ("scope" in activation) {
      return yield* publish(id, {
        attempts,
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

  const syncQueued = (id: ExtensionId) => oneAtATime.withPermit(sync(id));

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
      yield* Effect.forEach(ids, syncQueued, { discard: true });
    });

  /** Watches until the watcher fails or closes. `afterInstall` runs once it is listening. */
  const watchOnce = (directory: string, afterInstall: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const pending = new Set<ExtensionId>();
      const installed = yield* Latch.make();
      yield* Effect.forkScoped(Effect.andThen(installed.await, afterInstall));
      const fileEvents = fs.watch(directory, {
        recursive: true,
        onReady: () => {
          installed.openUnsafe();
        },
      });
      yield* fileEvents.pipe(
        Stream.map((event) => path.normalize(event.path).split(path.sep)[0]),
        Stream.filter(isExtensionId),
        Stream.tap((id) => Effect.sync(() => pending.add(id))),
        Stream.debounce(RELOAD_DEBOUNCE),
        Stream.runForEach(() => {
          const ids = [...pending];
          pending.clear();
          return Effect.forEach(ids, syncQueued, { discard: true });
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.logDebug(`The watcher on ${directory} stopped and will restart.`, cause),
      ),
    );

  /**
   * Resolves once the first watcher is installed, so a scan after it misses
   * nothing. Node's recursive watcher fails when a folder is deleted under it,
   * so a stopped watcher is replaced and the directory read again.
   */
  const watch = Effect.fnUntraced(function* (directory: string) {
    const started = yield* Latch.make();
    yield* watchOnce(directory, started.open).pipe(
      Effect.ensuring(started.open),
      Effect.andThen(
        Effect.forever(
          Effect.sleep(WATCH_RESTART_DELAY).pipe(
            Effect.andThen(watchOnce(directory, rescan(directory))),
          ),
        ),
      ),
      Effect.forkScoped,
    );
    yield* started.await;
  });

  for (const { source, directory } of sources) {
    if (source === "space") yield* fs.makeDirectory(directory, { recursive: true });
  }
  const watched = yield* Effect.filter(sources, ({ directory }) => isDirectory(directory));
  for (const { directory } of watched) {
    yield* watch(directory);
  }
  const initial = new Set<ExtensionId>();
  for (const { directory } of watched) {
    for (const id of yield* idsIn(directory)) initial.add(id);
  }
  yield* Effect.forEach(initial, syncQueued, { discard: true });

  const statuses = Effect.sync(() => [...loaded.values()].map((entry) => entry.status));

  return ExtensionHost.of({
    list: statuses,
    watch: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot: ExtensionEvent = { _tag: "Snapshot", extensions: yield* statuses };
        return Stream.concat(Stream.succeed(snapshot), Stream.fromSubscription(subscription));
      }),
    ),
  });
});

export const layer = Layer.effect(ExtensionHost, make);
