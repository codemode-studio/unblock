import {
  type ExtensionEvent,
  type ExtensionIcon,
  ExtensionId,
  ExtensionManifest,
  type ExtensionSource,
  type ExtensionStatus,
  type ExtensionViewSource,
} from "@unblock/contracts/extension";
import { LocaleCatalog, type LocaleCatalogs, LocaleCode } from "@unblock/contracts/locale";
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
import * as Feeds from "./feeds.ts";
import { Links } from "./links.ts";
import * as KernelRegistry from "./registry.ts";
import { Settings } from "./settings.ts";
import * as Start from "./start.ts";
import { memory, Store as KernelStore } from "./store.ts";
import { Streams } from "./streams.ts";

export interface ExtensionSourceDirectory {
  readonly source: ExtensionSource;
  readonly directory: string;
  /** Loads each extension once: a newer Unblock may replace these files under the running one. */
  readonly loadedOnce?: boolean;
}

export type ExtensionStage = "import" | "activate" | "unload";

export interface DisabledAtStart {
  readonly id: ExtensionId;
  readonly reason: string;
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
    /** Marks an extension's import, activation or unload while it runs, returning a release function. */
    readonly stage?: (stage: ExtensionStage, id: ExtensionId) => () => void;
    /** A space extension blamed for stalling the previous kernel, disabled before preloading. */
    readonly disableAtStart?: DisabledAtStart;
    /** Extensions that must stay enabled and cannot be disabled. */
    readonly required?: ReadonlyArray<ExtensionId>;
    /** Hard runtime dependencies declared by the host (extension id -> required extension ids). */
    readonly dependencies?: Readonly<Record<string, ReadonlyArray<ExtensionId>>>;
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
  readonly locales: LocaleCatalogs;
  readonly icons: ReadonlyArray<ExtensionIcon>;
  readonly views: ReadonlyArray<ExtensionViewSource>;
  readonly icon: string | undefined;
  readonly scope: Scope.Closeable;
}

interface Loaded {
  readonly status: ExtensionStatus;
  readonly active: Active | undefined;
}

const RELOAD_DEBOUNCE = "100 millis";
const TRIAL_LIMIT = "10 seconds";
const EXTENSION_STAGE_LIMIT = "30 seconds";
const SLOW_UNLOAD = "10 seconds";
const WATCH_RESTART_DELAY = 100;
const WATCH_RETRY_LIMIT = 5_000;
const WALK_CONCURRENCY = 16;
/**
 * Linux without multigrain timestamps stamps a file from a clock that advances
 * once a tick, at worst every 10 ms.
 */
const TIMESTAMP_TICK = 10;
const CRASH_LIMIT = 3;
const CRASH_WINDOW = 10 * 60_000;
const HOST_STORE_ID = ExtensionId.make("extensions");
const DISABLED_STORE_KEY = "host.disabledExtensions";
const DISABLED_REASONS_STORE_KEY = "host.disabledExtensionReasons";
const isExtensionId = Schema.is(ExtensionId);
const isLocaleCode = Schema.is(LocaleCode);
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));
const decodeLocaleCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(LocaleCatalog));
const decodeDisabledIds = Schema.decodeUnknownOption(Schema.Array(ExtensionId));
const decodeDisabledReasons = Schema.decodeUnknownOption(Schema.Record(ExtensionId, Schema.String));

const sameDisabling = (
  a: Pick<ExtensionStatus, "canDisable" | "neededBy">,
  b: Pick<ExtensionStatus, "canDisable" | "neededBy">,
) => a.canDisable === b.canDisable && a.neededBy?.join() === b.neededBy?.join();

const sameStatus = (a: ExtensionStatus, b: ExtensionStatus) =>
  a.id === b.id &&
  a.source === b.source &&
  a.path === b.path &&
  a.state === b.state &&
  a.generation === b.generation &&
  a.name === b.name &&
  a.version === b.version &&
  a.description === b.description &&
  a.error === b.error &&
  a.enabled === b.enabled &&
  sameDisabling(a, b) &&
  a.icon === b.icon &&
  a.hasIcons === b.hasIcons &&
  (a.views?.length ?? 0) === (b.views?.length ?? 0) &&
  (a.views ?? []).every((v, i) => v === b.views?.[i]);

const ICON_STEM = /^[a-z0-9][a-z0-9-]*$/;
const resolveIcon = (
  id: ExtensionId,
  wanted: string | undefined,
  icons: ReadonlyArray<ExtensionIcon>,
): string | undefined => {
  const byName = new Set(icons.map((each) => each.name));
  if (wanted !== undefined && wanted.trim() !== "") {
    const raw = wanted.trim();
    const qualified = raw.includes("/") ? raw : `${id}/${raw}`;
    return byName.has(qualified) ? qualified : raw;
  }
  const defaultIcon = `${id}/icon`;
  return byName.has(defaultIcon) ? defaultIcon : undefined;
};

const MAX_ICON_BYTES = 64 * 1024;
const MAX_VIEW_BYTES = 256 * 1024;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

const described = ({ name, version, description }: ExtensionManifest) => ({
  name,
  version,
  ...(description === undefined ? {} : { description }),
});

const lastDescribed = (loaded: Loaded | undefined) => {
  const { name, version, description } = loaded?.status ?? {};
  return {
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
    ...(description === undefined ? {} : { description }),
  };
};

const isIgnored = (name: string, source: ExtensionSource, topLevel: boolean) =>
  name === "node_modules" ||
  name.startsWith(".") ||
  (source === "builtin" && topLevel && name === "views");

const extensionChangedBy = (source: ExtensionSource, [id, ...inside]: ReadonlyArray<string>) =>
  inside.some((name, index) => isIgnored(name, source, index === 0)) ? undefined : id;

const deactivate = (active: Active | undefined) =>
  active === undefined ? Effect.void : Scope.close(active.scope, Exit.void);

const logStatus = ({ id, source, state, generation, version, error }: ExtensionStatus) =>
  (state === "disabled"
    ? Effect.logDebug("Extension disabled")
    : error === undefined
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
  const {
    sources,
    typechecker,
    dataDirectory,
    home,
    watcher,
    stage,
    disableAtStart,
    required = [],
    dependencies = {},
  } = yield* ExtensionHostConfig;
  const hostScope = yield* Effect.scope;
  const extensionsScope = yield* Scope.fork(hostScope);

  const inStage = <A, E, R>(
    kind: ExtensionStage,
    id: ExtensionId,
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    stage === undefined
      ? self
      : Effect.suspend(() => {
          const leave = stage(kind, id);
          return Effect.ensuring(self, Effect.sync(leave));
        });

  const loaded = new Map<ExtensionId, Loaded>();
  const filesAtLoad = new Map<ExtensionId, string | undefined>();
  const manifestRequires = new Map<ExtensionId, ReadonlyArray<ExtensionId>>();
  const requiredSet = new Set<ExtensionId>(required);
  const configuredDependencies = new Map<ExtensionId, ReadonlyArray<ExtensionId>>(
    Object.entries(dependencies).flatMap(([id, deps]) =>
      isExtensionId(id) ? [[id, deps.filter((dep) => dep !== id)]] : [],
    ),
  );
  const hostStore = store.forExtension(HOST_STORE_ID);
  const disabled = new Set<ExtensionId>();
  const disabledReasons = new Map<ExtensionId, string>();

  const directDependenciesOf = (id: ExtensionId): ReadonlySet<ExtensionId> => {
    const out = new Set<ExtensionId>();
    for (const dep of configuredDependencies.get(id) ?? []) {
      if (dep !== id) out.add(dep);
    }
    for (const dep of manifestRequires.get(id) ?? []) {
      if (dep !== id) out.add(dep);
    }
    return out;
  };

  const allDependenciesOf = (id: ExtensionId): ReadonlySet<ExtensionId> => {
    const visited = new Set<ExtensionId>([id]);
    const out = new Set<ExtensionId>();
    const queue = [...directDependenciesOf(id)];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (visited.has(next)) continue;
      visited.add(next);
      out.add(next);
      for (const dep of directDependenciesOf(next)) {
        if (!visited.has(dep)) queue.push(dep);
      }
    }
    return out;
  };

  const updateManifestRequires = (id: ExtensionId, manifest: ExtensionManifest) => {
    const list = (manifest.requires ?? []).filter((dep) => dep !== id);
    if (list.length === 0) manifestRequires.delete(id);
    else manifestRequires.set(id, list);
  };

  const protectedByRequired = (id: ExtensionId): ReadonlyArray<ExtensionId> => {
    const blockers: Array<ExtensionId> = [];
    for (const req of requiredSet) {
      if (req !== id && allDependenciesOf(req).has(id)) blockers.push(req);
    }
    return blockers.toSorted();
  };

  const enabledDependentsOf = (id: ExtensionId): ReadonlyArray<ExtensionId> =>
    [...loaded.keys()]
      .filter(
        (other) => other !== id && !disabled.has(other) && directDependenciesOf(other).has(id),
      )
      .toSorted();

  const disableRefusal = (id: ExtensionId): string | undefined => {
    if (requiredSet.has(id)) {
      return `${id} is a required foundation extension and cannot be disabled.`;
    }
    const reqBlockers = protectedByRequired(id);
    if (reqBlockers.length > 0) {
      const list = reqBlockers.join(", ");
      return `${id} cannot be disabled because required extension ${list} depends on it.`;
    }
    const dependents = enabledDependentsOf(id);
    if (dependents.length > 0) {
      const list = dependents.join(", ");
      return `Cannot disable ${id} while ${list} ${dependents.length === 1 ? "is" : "are"} enabled. Disable ${list} first.`;
    }
    return undefined;
  };

  const disabling = (id: ExtensionId): Pick<ExtensionStatus, "canDisable" | "neededBy"> => {
    const alwaysOn = requiredSet.has(id) || protectedByRequired(id).length > 0;
    const neededBy = alwaysOn ? [] : enabledDependentsOf(id);
    return {
      canDisable: disableRefusal(id) === undefined,
      ...(neededBy.length === 0 ? {} : { neededBy }),
    };
  };

  const persistDisabled = (next: ReadonlySet<ExtensionId>) =>
    hostStore.setValue(DISABLED_STORE_KEY, [...next].toSorted());

  const persistDisabledReasons = (next: ReadonlyMap<ExtensionId, string>) =>
    hostStore.setValue(DISABLED_REASONS_STORE_KEY, Object.fromEntries(next));

  const protectedAtStart = new Set<ExtensionId>(requiredSet);
  for (const req of requiredSet) {
    for (const dep of allDependenciesOf(req)) protectedAtStart.add(dep);
  }

  const storedDisabled = yield* hostStore
    .getValue(DISABLED_STORE_KEY)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Could not read disabled extensions from store: ${error.message}`).pipe(
          Effect.as(undefined),
        ),
      ),
    );
  if (storedDisabled !== undefined) {
    const decoded = decodeDisabledIds(storedDisabled);
    if (Option.isSome(decoded)) {
      for (const id of decoded.value) {
        if (!protectedAtStart.has(id)) disabled.add(id);
      }
    } else {
      yield* Effect.logWarning("Ignoring invalid disabled extensions state in store.");
    }
  }

  const storedReasons = yield* hostStore
    .getValue(DISABLED_REASONS_STORE_KEY)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Could not read disabled extension reasons from store: ${error.message}`,
        ).pipe(Effect.as(undefined)),
      ),
    );
  if (storedReasons !== undefined) {
    const decoded = decodeDisabledReasons(storedReasons);
    if (Option.isSome(decoded)) {
      for (const [id, reason] of Object.entries(decoded.value)) {
        if (isExtensionId(id) && disabled.has(id)) disabledReasons.set(id, reason);
      }
    } else {
      yield* Effect.logWarning("Ignoring invalid disabled extension reasons in store.");
    }
  }

  let loads = 0;
  const changes = Feeds.make<ExtensionEvent>();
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

  if (disableAtStart !== undefined && !protectedAtStart.has(disableAtStart.id)) {
    const located = yield* locate(disableAtStart.id);
    if (located?.source === "space") {
      disabled.add(disableAtStart.id);
      disabledReasons.set(disableAtStart.id, disableAtStart.reason);
      yield* persistDisabled(disabled).pipe(
        Effect.andThen(persistDisabledReasons(disabledReasons)),
        Effect.catch((error) =>
          Effect.logWarning(
            `Could not save disabled state for ${disableAtStart.id}: ${error.message}`,
          ),
        ),
      );
    }
  }

  /**
   * Each of an extension's own files with its size, time and inode, as one
   * string. Undefined, which equals no other, when a file's time is within a
   * timestamp tick of the walk's start or later, since a write after the walk
   * in that tick could leave all three the same.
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
                  if (time !== undefined && time >= began - TIMESTAMP_TICK) racy = true;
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

  /** Whether an extension was added from a Git server, so its code is not the user's own. */
  const isFromGit = (id: ExtensionId, source: ExtensionSource) =>
    source === "builtin"
      ? Effect.succeed(false)
      : hostStore.get(Extensions.SOURCES, id).pipe(
          Effect.map((origin) => origin !== undefined),
          Effect.mapError(
            (error) =>
              new ExtensionLoadError({
                reason: `Could not read where ${id} was added from, so its code was not run: ${error.message}`,
              }),
          ),
        );

  type PreloadedCandidate = Result.Result<
    {
      readonly manifest: ExtensionManifest;
      readonly locales: LocaleCatalogs;
      readonly icons: ReadonlyArray<ExtensionIcon>;
      readonly views: ReadonlyArray<ExtensionViewSource>;
      readonly icon: string | undefined;
      readonly extension: Extension.Extension;
    },
    ExtensionLoadError
  >;
  type PreloadedStart = {
    readonly root: string;
    readonly files: string | undefined;
    readonly candidate: PreloadedCandidate;
  };
  const preloadedAtStart = new Map<ExtensionId, Fiber.Fiber<PreloadedStart | undefined>>();

  const readLocales = Effect.fnUntraced(function* (root: string) {
    const folder = path.join(root, "locales");
    if (!(yield* isDirectory(folder))) return {} as LocaleCatalogs;
    const names = yield* fs
      .readDirectory(folder)
      .pipe(
        Effect.mapError(
          (error) =>
            new ExtensionLoadError({ reason: `Could not read locales/: ${error.message}` }),
        ),
      );
    const catalogs: Record<string, LocaleCatalog> = {};
    for (const name of names.toSorted()) {
      if (name.startsWith(".")) continue;
      if (!name.endsWith(".json")) {
        return yield* new ExtensionLoadError({
          reason: `locales/${name} must be a .json catalog file.`,
        });
      }
      const code = name.slice(0, -5);
      if (!isLocaleCode(code)) {
        return yield* new ExtensionLoadError({
          reason: `locales/${name} is not a valid locale code.`,
        });
      }
      const file = path.join(folder, name);
      const text = yield* fs.readFileString(file).pipe(
        Effect.mapError(
          (error) =>
            new ExtensionLoadError({
              reason: `Could not read locales/${name}: ${error.message}`,
            }),
        ),
      );
      catalogs[code] = yield* decodeLocaleCatalog(text).pipe(
        Effect.mapError(
          () =>
            new ExtensionLoadError({
              reason: `locales/${name} must be a flat JSON object mapping keys to strings.`,
            }),
        ),
      );
    }
    if (!Object.hasOwn(catalogs, "en")) {
      return yield* new ExtensionLoadError({
        reason: "locales/en.json is required when a locales/ folder is present.",
      });
    }
    return catalogs as LocaleCatalogs;
  });

  const checkedAsset = Effect.fnUntraced(function* (root: string, file: string) {
    const canonical = yield* Effect.all([fs.realPath(root), fs.realPath(file)]).pipe(
      Effect.mapError((error) => new ExtensionLoadError({ reason: error.message })),
    );
    if (!canonical[1].startsWith(canonical[0] + path.sep))
      return yield* new ExtensionLoadError({
        reason: "Extension assets must stay inside the extension folder.",
      });
    return canonical[1];
  });

  const readIcons = Effect.fnUntraced(function* (root: string, id: ExtensionId) {
    const folder = path.join(root, "icons");
    if (!(yield* isDirectory(folder))) return [] as ReadonlyArray<ExtensionIcon>;
    const names = yield* fs
      .readDirectory(folder)
      .pipe(
        Effect.mapError(
          (error) => new ExtensionLoadError({ reason: `Could not read icons/: ${error.message}` }),
        ),
      );
    const icons: Array<ExtensionIcon> = [];
    for (const name of names.toSorted()) {
      if (name.startsWith(".")) continue;
      if (!name.endsWith(".svg")) {
        return yield* new ExtensionLoadError({
          reason: `icons/${name} must be an .svg file.`,
        });
      }
      const stem = name.slice(0, -4);
      if (!ICON_STEM.test(stem)) {
        return yield* new ExtensionLoadError({
          reason: `icons/${name} must use a lowercase kebab-case filename.`,
        });
      }
      const file = yield* checkedAsset(root, path.join(folder, name));
      const svg = yield* fs
        .readFileString(file)
        .pipe(
          Effect.mapError(
            (error) =>
              new ExtensionLoadError({ reason: `Could not read icons/${name}: ${error.message}` }),
          ),
        );
      if (utf8Bytes(svg) > MAX_ICON_BYTES) {
        return yield* new ExtensionLoadError({
          reason: `icons/${name} exceeds the ${MAX_ICON_BYTES} byte limit.`,
        });
      }
      if (!svg.includes("<svg")) {
        return yield* new ExtensionLoadError({
          reason: `icons/${name} must contain an <svg> element.`,
        });
      }
      icons.push({ name: `${id}/${stem}`, extensionId: id, svg });
    }
    return icons as ReadonlyArray<ExtensionIcon>;
  });

  const readViews = Effect.fnUntraced(function* (
    root: string,
    id: ExtensionId,
    manifest: ExtensionManifest,
  ) {
    const declared = manifest.views ?? [];
    if (declared.length === 0) return [] as ReadonlyArray<ExtensionViewSource>;
    const views: Array<ExtensionViewSource> = [];
    const seen = new Set<string>();
    const resolvedRoot = path.resolve(root);
    for (const item of declared) {
      const viewId = item.id.trim();
      const entry = item.entry.trim();
      if (!viewId.startsWith(id + ".") || seen.has(viewId)) {
        return yield* new ExtensionLoadError({
          reason: `extension.json views entry needs a unique id prefixed with ${id}. Got "${item.id}".`,
        });
      }
      seen.add(viewId);
      const file = path.resolve(resolvedRoot, entry);
      if (!file.startsWith(path.join(resolvedRoot, "views") + path.sep) || !file.endsWith(".js")) {
        return yield* new ExtensionLoadError({
          reason: `View "${viewId}" entry "${entry}" must be a .js file inside the extension's folder.`,
        });
      }
      const source = yield* fs.readFileString(yield* checkedAsset(root, file)).pipe(
        Effect.mapError(
          (error) =>
            new ExtensionLoadError({
              reason: `Could not read view "${viewId}" at ${entry}: ${error.message}`,
            }),
        ),
      );
      if (utf8Bytes(source) > MAX_VIEW_BYTES) {
        return yield* new ExtensionLoadError({
          reason: `View "${viewId}" at ${entry} exceeds the ${MAX_VIEW_BYTES} byte limit.`,
        });
      }
      if (item.stream !== undefined && !item.stream.startsWith(`${id}.`)) {
        return yield* new ExtensionLoadError({
          reason: `View "${viewId}" can only follow a stream of ${id}, not "${item.stream}".`,
        });
      }
      views.push({ ...item, id: viewId, extensionId: id, entry, source });
    }
    return views as ReadonlyArray<ExtensionViewSource>;
  });

  const loadCandidate = (
    { source, root }: { readonly source: ExtensionSource; readonly root: string },
    id: ExtensionId,
    checked?: ExtensionManifest,
  ) =>
    (checked === undefined ? readManifest(root) : Effect.succeed(checked)).pipe(
      Effect.flatMap((manifest) =>
        Effect.all({
          locales: readLocales(root),
          icons: readIcons(root, id),
          views: readViews(root, id, manifest),
          extension: load(id, isFromGit(id, source), root, manifest),
        }).pipe(
          Effect.map(({ locales, icons, views, extension }) => ({
            manifest,
            locales,
            icons,
            views: views.map((view) => {
              if (view.slot === undefined) return view;
              const icon = resolveIcon(id, view.icon ?? manifest.icon, icons);
              return { ...view, title: view.title ?? manifest.name, ...(icon && { icon }) };
            }),
            icon: resolveIcon(id, manifest.icon, icons),
            extension,
          })),
        ),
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

  const load = (
    id: ExtensionId,
    apart: Effect.Effect<boolean, ExtensionLoadError>,
    root: string,
    manifest: ExtensionManifest,
  ) =>
    Effect.flatMap(apart, (isolated) => {
      let extension: Extension.Extension | undefined;
      let crashes: ReadonlyArray<number> = [];
      const stopped = (reason: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          crashes = [...crashes.filter((at) => now - at < CRASH_WINDOW), now];
          yield* restart(id, extension, reason, crashes.length > CRASH_LIMIT);
        }).pipe(Effect.forkIn(hostScope), Effect.asVoid);
      return inStage(
        "import",
        id,
        loader.load({
          root,
          entry: entryOf(root, manifest),
          attempt: ++loads,
          ...(isolated ? { isolated: { stopped } } : {}),
        }),
      ).pipe(
        Effect.tap((loadedNow) =>
          Effect.sync(() => {
            extension = loadedNow;
          }),
        ),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: EXTENSION_STAGE_LIMIT,
        orElse: () =>
          Effect.fail(
            new ExtensionLoadError({
              reason: `Import did not finish within ${EXTENSION_STAGE_LIMIT}.`,
            }),
          ),
      }),
    );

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
    locales: LocaleCatalogs,
    services: Effect.Success<ReturnType<typeof live>>,
    activation: Extension.Extension["activate"],
  ) =>
    Effect.suspend(() => {
      let activating = true;
      const whileActivating: Extensions.Extensions["Service"] = {
        ...extensions,
        tryActivate: (other, folder) =>
          activating
            ? Effect.fail(
                new Extensions.ActivationFailed({
                  id: other,
                  reason: `${id} tried to activate ${other} while activating. Try it from a command instead.`,
                }),
              )
            : extensions.tryActivate(other, folder),
        swap: (other, folder) =>
          activating
            ? Effect.fail(
                new Extensions.ExtensionSwapFailed({
                  id: other,
                  reason: `${id} tried to swap ${other} while activating. Try it from a command instead.`,
                }),
              )
            : extensions.swap(other, folder),
        setEnabled: (other, enabled) =>
          activating
            ? Effect.fail(
                new Extensions.ExtensionToggleFailed({
                  id: other,
                  reason: `${id} tried to ${enabled ? "enable" : "disable"} ${other} while activating. Try it from a command instead.`,
                }),
              )
            : extensions.setEnabled(other, enabled),
        disableMissing: (other) =>
          activating
            ? Effect.fail(
                new Extensions.ExtensionToggleFailed({
                  id: other,
                  reason: `${id} tried to disable ${other} while activating. Try it from a command instead.`,
                }),
              )
            : extensions.disableMissing(other),
      };
      return activation.pipe(
        Effect.provideService(ExtensionContext, { id, manifest, locales }),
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
        yield* inStage("unload", id, Scope.close(inner, exit));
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
    locales: LocaleCatalogs,
    extension: Extension.Extension,
  ) {
    const { outer, inner } = yield* extensionScopes(id);
    const exit = yield* live(id, manifest).pipe(
      Effect.flatMap((services) =>
        inStage("activate", id, withServices(id, manifest, locales, services, extension.activate)),
      ),
      Effect.timeoutOption(EXTENSION_STAGE_LIMIT),
      Scope.provide(inner),
      Effect.exit,
    );
    if (Exit.isSuccess(exit) && Option.isSome(exit.value)) return { scope: outer };
    yield* Scope.close(outer, exit);
    return {
      reason: Exit.isSuccess(exit)
        ? `Activation did not finish within ${EXTENSION_STAGE_LIMIT}.`
        : `Activation failed: ${Cause.pretty(exit.cause)}`,
    };
  });

  const publish = Effect.fnUntraced(function* (id: ExtensionId, next: Loaded) {
    const before = loaded.get(id);
    const apart = yield* Effect.orElseSucceed(isFromGit(id, next.status.source), () => false);
    const stillRuns = before?.active !== undefined && before.active.scope === next.active?.scope;
    const isolation = stillRuns
      ? before.status.isolation
      : apart
        ? yield* loader.isolation
        : undefined;
    const { isolation: _before, ...rest } = next.status;
    const status: ExtensionStatus = {
      ...rest,
      ...(isolation === undefined ? {} : { isolation }),
    };
    loaded.set(id, { ...next, status });
    yield* logStatus(status);
    yield* changes.publish({ _tag: "Updated", status });
  });

  const refreshDisabling = Effect.fnUntraced(function* () {
    for (const [otherId, entry] of loaded) {
      const next = disabling(otherId);
      if (sameDisabling(entry.status, next)) continue;
      const { neededBy: _before, ...rest } = entry.status;
      const status: ExtensionStatus = { ...rest, ...next };
      loaded.set(otherId, { ...entry, status });
      yield* changes.publish({ _tag: "Updated", status });
    }
  });

  const enableRefusal = Effect.fnUntraced(function* (id: ExtensionId, manifest: ExtensionManifest) {
    const initialDeps = new Set<ExtensionId>([
      ...(configuredDependencies.get(id) ?? []),
      ...(manifest.requires ?? []),
    ]);
    initialDeps.delete(id);
    const missing: Array<ExtensionId> = [];
    const blocked: Array<ExtensionId> = [];
    const visited = new Set<ExtensionId>([id]);
    const queue = [...initialDeps];
    while (queue.length > 0) {
      const dep = queue.shift()!;
      if (visited.has(dep)) continue;
      visited.add(dep);
      if (disabled.has(dep)) {
        blocked.push(dep);
        continue;
      }
      const inLoaded = loaded.get(dep);
      const located = inLoaded === undefined ? yield* locate(dep) : undefined;
      if (inLoaded === undefined && located === undefined) {
        missing.push(dep);
        continue;
      }
      for (const transitive of directDependenciesOf(dep)) {
        if (!visited.has(transitive)) queue.push(transitive);
      }
      if (inLoaded === undefined && located !== undefined && !manifestRequires.has(dep)) {
        const depManifest = yield* readManifest(located.root).pipe(Effect.option);
        if (Option.isSome(depManifest)) {
          for (const transitive of depManifest.value.requires ?? []) {
            if (transitive !== dep && !visited.has(transitive)) queue.push(transitive);
          }
        }
      }
    }
    if (missing.length > 0) {
      const list = missing.toSorted().join(", ");
      return `Cannot enable ${id}: required extension ${list} ${missing.length === 1 ? "is" : "are"} not installed.`;
    }
    if (blocked.length > 0) {
      const list = blocked.toSorted().join(", ");
      return `Cannot enable ${id} while ${list} ${blocked.length === 1 ? "is" : "are"} disabled. Enable ${list} first.`;
    }
    return undefined;
  });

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
      Effect.gen(function* () {
        if (active !== undefined) updateManifestRequires(id, active.manifest);
        const manifest =
          active?.manifest ??
          Option.getOrUndefined(yield* Effect.option(readManifest(location.root)));
        yield* publish(id, {
          active,
          status:
            active === undefined
              ? {
                  ...place,
                  state: "failed",
                  generation: 0,
                  ...(manifest === undefined ? {} : described(manifest)),
                  error: reason,
                  enabled: true,
                  ...disabling(id),
                }
              : {
                  ...place,
                  state: "active",
                  generation: current?.status.generation ?? 0,
                  ...described(active.manifest),
                  error: reason,
                  enabled: true,
                  ...disabling(id),
                  ...(active.icon === undefined ? {} : { icon: active.icon }),
                  ...(active.icons.length ? { hasIcons: true } : {}),
                  ...(active.views.length === 0 ? {} : { views: active.views.map((v) => v.id) }),
                },
        });
        yield* refreshDisabling();
      });

    const candidate = preloaded ?? (yield* loadCandidate(location, id));
    if (candidate._tag === "Failure") {
      return yield* keepPrevious(candidate.failure.reason, previous);
    }

    const { manifest, locales, icons, views, icon, extension } = candidate.success;
    const depRefusal = yield* enableRefusal(id, manifest);
    if (depRefusal !== undefined) {
      if (previous === undefined) updateManifestRequires(id, manifest);
      return yield* keepPrevious(depRefusal, previous);
    }

    yield* deactivate(previous);
    const activation = yield* activate(id, manifest, locales, extension);

    if ("scope" in activation) {
      updateManifestRequires(id, manifest);
      yield* publish(id, {
        active: { extension, manifest, locales, icons, views, icon, scope: activation.scope },
        status: {
          ...place,
          state: "active",
          generation: (current?.status.generation ?? 0) + 1,
          ...described(manifest),
          enabled: true,
          ...disabling(id),
          ...(icon === undefined ? {} : { icon }),
          ...(icons.length ? { hasIcons: true } : {}),
          ...(views.length === 0 ? {} : { views: views.map((v) => v.id) }),
        },
      });
      yield* refreshDisabling();
      return;
    }

    if (previous === undefined) {
      updateManifestRequires(id, manifest);
      return yield* keepPrevious(activation.reason, undefined);
    }
    const restored = yield* activate(id, previous.manifest, previous.locales, previous.extension);
    return yield* keepPrevious(
      activation.reason,
      "scope" in restored ? { ...previous, scope: restored.scope } : undefined,
    );
  });

  /** Activates an isolated extension again after its process ended, or turns it off after too many times. */
  const restart = (
    id: ExtensionId,
    extension: Extension.Extension | undefined,
    reason: string,
    giveUp: boolean,
  ) =>
    oneAtATime.withPermit(
      Effect.gen(function* () {
        const current = loaded.get(id);
        const active = current?.active;
        if (current === undefined || active === undefined || active.extension !== extension) return;
        yield* deactivate(active);
        const activation = giveUp
          ? { reason: `It stopped ${CRASH_LIMIT + 1} times in 10 minutes. ${reason}` }
          : yield* activate(id, active.manifest, active.locales, active.extension);
        if ("scope" in activation) {
          yield* Effect.logWarning(`Extension ${id} was started again. ${reason}`);
          yield* publish(id, {
            active: { ...active, scope: activation.scope },
            status: { ...current.status, generation: current.status.generation + 1 },
          });
        } else {
          const { icon: _icon, hasIcons: _hasIcons, views: _views, ...status } = current.status;
          yield* publish(id, {
            active: undefined,
            status: { ...status, state: "failed", error: activation.reason },
          });
          yield* refreshDisabling();
        }
        yield* settings.extensionChanged(id);
      }),
    );

  /** Loads, reloads or removes an extension as its folder now is, and says whether it did. */
  const sync = Effect.fnUntraced(function* (id: ExtensionId, atStart = false) {
    const current = loaded.get(id);
    const location = yield* locate(id);

    if (location === undefined) {
      if (current === undefined) return false;
      yield* deactivate(current.active);
      loaded.delete(id);
      filesAtLoad.delete(id);
      manifestRequires.delete(id);
      if (disabled.delete(id)) {
        yield* persistDisabled(disabled).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`Could not clean disabled state for removed ${id}: ${error.message}`),
          ),
        );
      }
      if (disabledReasons.delete(id)) {
        yield* persistDisabledReasons(disabledReasons).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `Could not clean disabled reason for removed ${id}: ${error.message}`,
            ),
          ),
        );
      }
      yield* Effect.logDebug("Extension removed").pipe(Effect.annotateLogs({ extension: id }));
      yield* changes.publish({ _tag: "Removed", id });
      yield* refreshDisabling();
      return true;
    }

    if (disabled.has(id)) {
      const preloadFiber = atStart && current === undefined ? preloadedAtStart.get(id) : undefined;
      if (preloadFiber !== undefined) preloadedAtStart.delete(id);
      const manifest = yield* readManifest(location.root).pipe(Effect.option);
      if (Option.isSome(manifest)) updateManifestRequires(id, manifest.value);
      const about = Option.isSome(manifest) ? described(manifest.value) : lastDescribed(current);
      const reason = disabledReasons.get(id);
      const nextStatus: ExtensionStatus = {
        id,
        source: location.source,
        path: location.root,
        state: "disabled",
        ...(Option.isSome(manifest) && manifest.value.icon ? { icon: manifest.value.icon } : {}),
        generation: current?.status.generation ?? 0,
        ...about,
        ...(reason === undefined ? {} : { error: reason }),
        enabled: false,
        ...disabling(id),
      };
      if (
        current !== undefined &&
        current.active === undefined &&
        sameStatus(current.status, nextStatus)
      ) {
        return false;
      }
      yield* deactivate(current?.active);
      filesAtLoad.delete(id);
      yield* publish(id, { active: undefined, status: nextStatus });
      yield* refreshDisabling();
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

  const setEnabled = (id: ExtensionId, enabled: boolean) =>
    oneAtATime.withPermit(
      Effect.gen(function* () {
        const failToggle = (reason: string) => new Extensions.ExtensionToggleFailed({ id, reason });

        const current = loaded.get(id);
        const location = yield* locate(id);
        if (current === undefined && location === undefined) {
          return yield* failToggle(`No extension named ${id}.`);
        }

        if (!enabled) {
          const refusal = disableRefusal(id);
          if (refusal !== undefined) return yield* failToggle(refusal);
          const reason = disabledReasons.get(id);
          if (
            disabled.has(id) &&
            current !== undefined &&
            current.active === undefined &&
            reason === undefined
          ) {
            return current.status;
          }
          const nextDisabled = new Set(disabled);
          nextDisabled.add(id);
          yield* persistDisabled(nextDisabled).pipe(
            Effect.mapError((error) =>
              failToggle(`Could not save disabled state for ${id}: ${error.message}`),
            ),
          );
          disabled.add(id);
          if (disabledReasons.delete(id)) {
            yield* Effect.mapError(persistDisabledReasons(disabledReasons), (error) =>
              failToggle(`Could not save who turned ${id} off: ${error.message}`),
            );
          }
          yield* deactivate(current?.active);
          filesAtLoad.delete(id);
          const manifest =
            location === undefined
              ? Option.none()
              : yield* readManifest(location.root).pipe(Effect.option);
          if (Option.isSome(manifest)) updateManifestRequires(id, manifest.value);
          const about = Option.isSome(manifest)
            ? described(manifest.value)
            : lastDescribed(current);
          const nextStatus: ExtensionStatus = {
            id,
            source: location?.source ?? current!.status.source,
            path: location?.root ?? current!.status.path,
            state: "disabled",
            ...(Option.isSome(manifest) && manifest.value.icon
              ? { icon: manifest.value.icon }
              : {}),
            generation: current?.status.generation ?? 0,
            ...about,
            enabled: false,
            ...disabling(id),
          };
          yield* publish(id, { active: undefined, status: nextStatus });
          yield* refreshDisabling();
          yield* settings.extensionChanged(id);
          return loaded.get(id)?.status ?? nextStatus;
        }

        if (!disabled.has(id) && current?.active !== undefined) {
          return current.status;
        }
        if (location === undefined) {
          return yield* failToggle(`No extension named ${id}.`);
        }
        const manifest = yield* readManifest(location.root).pipe(
          Effect.mapError((error) => failToggle(`Could not enable ${id}: ${error.reason}`)),
        );
        const depRefusal = yield* enableRefusal(id, manifest);
        if (depRefusal !== undefined) return yield* failToggle(depRefusal);

        const files = yield* filesOf(location.root, location.source);
        const candidate = yield* loadCandidate(location, id, manifest);
        if (candidate._tag === "Failure") {
          return yield* failToggle(`Could not enable ${id}: ${candidate.failure.reason}`);
        }
        const { locales, icons, views, icon, extension } = candidate.success;
        const activation = yield* activate(id, manifest, locales, extension);
        if (!("scope" in activation)) {
          return yield* failToggle(`Could not enable ${id}: ${activation.reason}`);
        }
        const nextDisabled = new Set(disabled);
        nextDisabled.delete(id);
        const persisted = yield* persistDisabled(nextDisabled).pipe(Effect.result);
        if (persisted._tag === "Failure") {
          yield* Scope.close(activation.scope, Exit.void);
          return yield* failToggle(
            `Could not save enabled state for ${id}: ${persisted.failure.message}`,
          );
        }
        disabled.delete(id);
        if (disabledReasons.delete(id)) {
          yield* persistDisabledReasons(disabledReasons).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`Could not clear why ${id} was disabled: ${error.message}`),
            ),
          );
        }
        updateManifestRequires(id, manifest);
        filesAtLoad.set(id, files);
        const nextStatus: ExtensionStatus = {
          id,
          source: location.source,
          path: location.root,
          state: "active",
          generation: (current?.status.generation ?? 0) + 1,
          ...described(manifest),
          enabled: true,
          ...disabling(id),
          ...(icon === undefined ? {} : { icon }),
          ...(icons.length ? { hasIcons: true } : {}),
          ...(views.length === 0 ? {} : { views: views.map((v) => v.id) }),
        };
        yield* publish(id, {
          active: { extension, manifest, locales, icons, views, icon, scope: activation.scope },
          status: nextStatus,
        });
        yield* refreshDisabling();
        yield* settings.extensionChanged(id);
        return loaded.get(id)?.status ?? nextStatus;
      }),
    );

  const syncAndTell = (id: ExtensionId, atStart = false) =>
    sync(id, atStart).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && !exit.value ? Effect.void : settings.extensionChanged(id),
      ),
    );

  const syncQueued = (id: ExtensionId, atStart = false) =>
    oneAtATime.withPermit(syncAndTell(id, atStart));

  const disableMissing = (id: ExtensionId) =>
    oneAtATime.withPermit(
      Effect.gen(function* () {
        const failToggle = (reason: string) => new Extensions.ExtensionToggleFailed({ id, reason });
        yield* syncAndTell(id);
        if (loaded.has(id)) {
          return yield* failToggle(`${id} has a folder, so disable it as any other extension.`);
        }
        if (disabled.has(id)) return;
        const nextDisabled = new Set(disabled);
        nextDisabled.add(id);
        yield* persistDisabled(nextDisabled).pipe(
          Effect.mapError((error) =>
            failToggle(`Could not save disabled state for ${id}: ${error.message}`),
          ),
        );
        disabled.add(id);
      }),
    );

  const statuses = Effect.sync(() => [...loaded.values()].map((entry) => entry.status));

  const allIcons = Effect.sync(() =>
    [...loaded.values()].flatMap((entry) => entry.active?.icons ?? []),
  );

  const allViews = Effect.sync(() =>
    [...loaded.values()].flatMap((entry) => entry.active?.views ?? []),
  );

  const swap = (id: ExtensionId, folder: string) =>
    oneAtATime
      .withPermit(
        Effect.gen(function* () {
          const failSwap = (reason: string) => new Extensions.ExtensionSwapFailed({ id, reason });
          const location = yield* locate(id);
          if (location?.source !== "space") {
            return yield* failSwap(`No extension named ${id} in the space's extension folder.`);
          }
          const { root } = location;
          const aside = `${folder}.replaced`;
          yield* fs.rename(root, aside);
          yield* fs
            .rename(folder, root)
            .pipe(Effect.onError(() => Effect.ignore(fs.rename(aside, root))));
          yield* fs.rename(aside, folder);
          yield* syncAndTell(id);
          return (
            loaded.get(id)?.status ??
            (yield* failSwap(`${id} was removed while its new version loaded.`))
          );
        }).pipe(
          Effect.mapError((error) =>
            error instanceof Extensions.ExtensionSwapFailed
              ? error
              : new Extensions.ExtensionSwapFailed({
                  id,
                  reason: `Could not replace the files of ${id}: ${error.message}`,
                }),
          ),
        ),
      )
      .pipe(Effect.uninterruptible);

  const tryActivate = (id: string, folder?: string) =>
    Effect.gen(function* () {
      const notFound = new ExtensionLoadError({ reason: `No extension named ${id}.` });
      if (!isExtensionId(id)) return yield* notFound;
      const installed = yield* locate(id);
      if (installed === undefined) return yield* notFound;
      const root = folder ?? installed.root;
      const isInstalled = path.resolve(root) === installed.root;
      const manifest = yield* readManifest(root);
      const locales = yield* readLocales(root);
      yield* readIcons(root, id);
      yield* readViews(root, id, manifest);
      const apart = isInstalled ? isFromGit(id, installed.source) : Effect.succeed(true);
      const extension = yield* load(id, apart, root, manifest);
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
        if (!isInstalled && disabled.has(id)) {
          return yield* new ExtensionLoadError({
            reason: `${id} is off, so its new version was not run.`,
          });
        }
        yield* inStage(
          "activate",
          id,
          withServices(id, manifest, locales, services, extension.activate),
        );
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
    icons: allIcons,
    views: allViews,
    sources,
    started: Effect.andThen(Deferred.await(loadedAtStart), Effect.ignore(start.answered)),
    tryActivate,
    swap,
    setEnabled,
    disableMissing,
    holdsSecret: settings.holdsSecret,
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
  const present = yield* Effect.filter(sources, ({ directory }) => isDirectory(directory));
  for (const source of present) if (!source.loadedOnce) yield* watch(source);
  const initial = new Set<ExtensionId>();
  const isolated = new Set<ExtensionId>();
  for (const { source, directory } of present) {
    for (const id of yield* idsIn(directory)) {
      const fromGit = isFromGit(id, source).pipe(Effect.catch(() => Effect.succeed(true)));
      (!disabled.has(id) && (yield* fromGit) ? isolated : initial).add(id);
    }
  }
  yield* start.expect(initial.size);
  const loadAtStart = (id: ExtensionId, atStart: boolean) =>
    syncQueued(id, atStart).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logError("Loading an extension at start failed", cause).pipe(
              Effect.annotateLogs({ extension: id }),
            ),
      ),
    );
  const preloadOne = (id: ExtensionId) =>
    Effect.flatMap(locate(id), (location) => {
      if (location === undefined || disabled.has(id)) return Effect.succeed(undefined);
      return Effect.flatMap(filesOf(location.root, location.source), (files) =>
        Effect.map(loadCandidate(location, id), (candidate) => ({
          root: location.root,
          files,
          candidate,
        })),
      );
    });
  /** What loaded without its settings loads again once a person has repaired their file. */
  const loadAgainOnceRepaired = Effect.gen(function* () {
    if (yield* settings.readable) return;
    yield* Deferred.await(loadedAtStart);
    yield* settings.repaired;
    for (const id of [...initial, ...isolated]) {
      filesAtLoad.delete(id);
      yield* loadAtStart(id, false);
    }
  });
  yield* Effect.forkIn(loadAgainOnceRepaired, hostScope, { startImmediately: true });
  yield* Effect.gen(function* () {
    for (const id of initial) {
      preloadedAtStart.set(id, yield* Effect.forkScoped(preloadOne(id)));
    }
    yield* Effect.forEach(
      initial,
      (id) => Effect.ensuring(loadAtStart(id, true), start.loadedOne),
      { discard: true },
    );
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
    Effect.andThen(Effect.forEach(isolated, (id) => loadAtStart(id, false), { discard: true })),
    Effect.forkIn(hostScope, { startImmediately: true }),
  );

  return ExtensionHost.of({
    list: statuses,
    unloading: Effect.sync(() => [...unloading]),
    watch: changes.subscribe<ExtensionEvent, ExtensionEvent, never, never>({
      snapshot: Effect.map(statuses, (all) => ({ _tag: "Snapshot", extensions: all })),
      first: (snapshot) => [snapshot],
      again: (snapshot) => [snapshot],
      each: (event) => [event],
    }),
  });
});

/** Loads the extensions found at start in the background; `Start` says when they have. */
export const layerStarting = Layer.effect(ExtensionHost, make);

/** Returns once every extension found at start has loaded, with a `Start` of its own. */
export const layer = Layer.effect(
  ExtensionHost,
  Effect.tap(make, () => Effect.flatMap(Start.Start, (start) => Effect.orDie(start.started))),
).pipe(Layer.provideMerge(Start.layer));
