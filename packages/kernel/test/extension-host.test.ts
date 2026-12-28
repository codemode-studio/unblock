import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { AccessLevel, type Caller } from "@unblock/contracts/caller";
import { ExtensionId, type ExtensionStatus } from "@unblock/contracts/extension";
import { DeviceId, MachineId } from "@unblock/contracts/machine";
import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import {
  Calls,
  Command,
  Extension,
  Extensions as SdkExtensions,
  Setting,
  Store as SdkStore,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { withShortFolder } from "../../../apps/cli/test/short-folder.ts";

import {
  Commands,
  Credentials,
  Devices,
  ExtensionHost,
  ExtensionLoader,
  KernelProcess,
  Links,
  MachineIdentity,
  Registry,
  RemoteDialer,
  RemoteListener,
  Rpc,
  Settings,
  Store,
  Start,
  Streams,
} from "../src/index.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

let home: string;
const builtin = () => NodePath.join(home, "builtin");
const space = () => NodePath.join(home, "space");

const write = (
  directory: string,
  id: string,
  behavior: string,
  capabilities: ReadonlyArray<string> = [],
) => {
  const root = NodePath.join(directory, id);
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "extension.json"),
    JSON.stringify({ name: id, version: "1.0.0", capabilities }),
  );
  NodeFS.writeFileSync(NodePath.join(root, "behavior"), behavior);
};

/** Dates each file of `id` an hour back, as files the host first reads long after they were written. */
const backdate = (directory: string, id: string, ageMs = 3_600_000) => {
  const then = new Date(Date.now() - ageMs);
  const root = NodePath.join(directory, id);
  for (const entry of NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      NodeFS.utimesSync(NodePath.join(entry.parentPath, entry.name), then, then);
    }
  }
};

const boom = (): never => {
  throw new Error("boom");
};

/** The host as the last extension that asked for it during activation sees it. */
let seenHost: SdkExtensions.Extensions["Service"] | undefined;
const tryActivate = (id: string) =>
  seenHost === undefined ? Effect.die("No extension saw the host.") : seenHost.tryActivate(id);

/** Signals a stalled import or activation. */
let holding: Deferred.Deferred<void> | undefined;

/** What a "lingers" extension's unload waits for, once its `say` ran: `reached` it completes, `released` it waits on. */
let lingering:
  | { readonly reached: Deferred.Deferred<void>; readonly released: Deferred.Deferred<void> }
  | undefined;

/**
 * Stands in for importing a module. An extension's `behavior` file is what its
 * `<id>.say` command answers, except "broken" (cannot be loaded), "dies" (its load
 * crashes with a defect), "refuses"
 * (loads, then fails to activate), "caller" (answers its caller as JSON),
 * "throws" (whose command and `<id>.watch` stream throw before returning),
 * "setting" (declares the setting `<id>.choice`), "counter" (counts its
 * activations in the store, declares and reads a setting named after the load,
 * and answers the count), "slow" (see `holding`), "lingers" (whose `say` adds a finalizer that
 * waits on `lingering`, as an extension that loads a module on first use does) and "tries-itself" (tries its
 * own activation while activating, and answers how that went). "disables:<id>"
 * disables the missing `<id>` while activating, and answers how that went. "relays:<id>"
 * runs `<id>.say` as an automation at read only, or at the level after an `@`
 * and as the caller kind after a second `@`, and answers its output or the
 * failure's tag. "forwards:<id>" accepts links and runs `<id>.say` as an
 * automation at full access for its own caller. "admin" answers its `say`,
 * which needs full access.
 */
let loadedIds: Array<string> = [];
/** Those the host asked to run apart from the kernel. */
let isolatedIds: Array<string> = [];
let heldBy: "system" | "node" = "node";

const loader = Layer.succeed(ExtensionLoader.ExtensionLoader, {
  isolation: Effect.sync(() => heldBy),
  load: ({ root, attempt, isolated }) =>
    Effect.gen(function* () {
      loadedIds.push(NodePath.basename(root));
      if (isolated !== undefined) isolatedIds.push(NodePath.basename(root));
      const behavior = NodeFS.readFileSync(NodePath.join(root, "behavior"), "utf8");
      if (behavior === "slow-import" && holding !== undefined) {
        yield* Deferred.succeed(holding, undefined);
        return yield* Effect.never;
      }
      if (behavior === "broken") {
        return yield* new ExtensionLoader.ExtensionLoadError({ reason: "Could not load it." });
      }
      if (behavior === "dies") return yield* Effect.die(new Error("The loader crashed."));
      const say = Command.make(`${NodePath.basename(root)}.say`, {
        title: "Say",
        input: Schema.Struct({}),
        output: Schema.String,
        access: behavior === "admin" ? "admin" : "read",
        expose: ["cli"],
      });
      if (behavior === "admin") {
        return Extension.make({ activate: Command.handle(say, () => Effect.succeed("ran")) });
      }
      if (behavior === "refuses") return Extension.make({ activate: Effect.fail("It refused.") });
      if (behavior === "caller") {
        return Extension.make({
          activate: Command.handle(say, (_, caller) => Effect.succeed(JSON.stringify(caller))),
        });
      }
      if (behavior === "for-links") {
        return Extension.make({
          activate: Command.handle({ ...say, expose: ["link"] }, () => Effect.succeed("ran")),
        });
      }
      if (behavior.startsWith("relays:")) {
        const [named = "", level = "read-only", who] = behavior.slice("relays:".length).split("@");
        const target = `${named}.say`;
        const as: Calls.As = {
          who: "automation",
          level: Schema.decodeUnknownSync(AccessLevel)(level),
        };
        if (who !== undefined) Object.assign(as, { who });
        return Extension.make({
          activate: Effect.gen(function* () {
            const calls = yield* Calls.Calls;
            yield* Command.handle(say, () =>
              calls.run(target, {}, as).pipe(
                Effect.map(String),
                Effect.catch((failure) =>
                  Effect.succeed(failure._tag === "CallFailed" ? failure.error : failure._tag),
                ),
              ),
            );
          }),
        });
      }
      if (behavior.startsWith("forwards:")) {
        const target = `${behavior.slice("forwards:".length)}.say`;
        return Extension.make({
          activate: Effect.gen(function* () {
            const calls = yield* Calls.Calls;
            yield* Command.handle({ ...say, expose: ["agent"], acceptsLinks: true }, (_, caller) =>
              calls.run(target, {}, { who: "automation", level: "full-access", for: caller }).pipe(
                Effect.map(String),
                Effect.catch((failure) =>
                  Effect.succeed(failure._tag === "CallFailed" ? failure.error : failure._tag),
                ),
              ),
            );
          }),
        });
      }
      if (behavior === "setting") {
        const choice = Setting.make(`${NodePath.basename(root)}.choice`, {
          title: "Choice",
          schema: Schema.String,
          default: "a",
        });
        return Extension.make({ activate: Setting.declare(choice) });
      }
      if (behavior === "fields" || behavior.startsWith("synced-")) {
        const look = Setting.make(`${NodePath.basename(root)}.look`, {
          title: "Look",
          schema: Schema.Struct({
            dark: behavior === "synced-secret" ? Setting.Secret : Schema.String,
          }),
          default: { dark: "" },
          sync: behavior !== "fields",
          ui: { scopes: behavior === "synced-machine" ? ["machine"] : ["user"] },
        });
        return Extension.make({ activate: Setting.declare(look) });
      }
      if (behavior === "counter") {
        const choice = Setting.make(`${NodePath.basename(root)}.choice${attempt}`, {
          title: "Choice",
          schema: Schema.String,
          default: "a",
        });
        return Extension.make({
          activate: Effect.gen(function* () {
            seenHost = yield* SdkExtensions.Extensions;
            const activations = yield* SdkStore.value("activations", Schema.Number);
            yield* activations.set(Option.getOrElse(yield* activations.get, () => 0) + 1);
            yield* Setting.declare(choice);
            yield* Setting.get(choice);
            yield* Command.handle(say, () =>
              activations.get.pipe(
                Effect.map((count) => String(Option.getOrElse(count, () => 0))),
                Effect.mapError((error) => new Command.Failure({ reason: error.message })),
              ),
            );
          }),
        });
      }
      if (behavior === "slow") {
        return Extension.make({
          activate: Effect.gen(function* () {
            seenHost = yield* SdkExtensions.Extensions;
            if (holding !== undefined) {
              yield* Deferred.succeed(holding, undefined);
              yield* Effect.never;
            }
            yield* Command.handle(say, () => Effect.succeed("done"));
          }),
        });
      }
      if (behavior === "after-start") {
        return Extension.make({
          activate: Effect.gen(function* () {
            const { started, list } = yield* SdkExtensions.Extensions;
            const seen = yield* Effect.forkScoped(
              Effect.andThen(
                started,
                Effect.map(list, (all) =>
                  all.flatMap((status) => (status.state === "active" ? [status.id] : [])),
                ),
              ),
            );
            yield* Command.handle(say, () =>
              Effect.map(Fiber.join(seen), (ids) => ids.toSorted().join(" ")),
            );
          }),
        });
      }
      if (behavior === "lingers") {
        return Extension.make({
          activate: Effect.gen(function* () {
            const scope = yield* Effect.scope;
            yield* Command.handle(say, () =>
              Effect.as(
                Scope.addFinalizer(
                  scope,
                  Effect.suspend(() =>
                    lingering === undefined
                      ? Effect.void
                      : Effect.andThen(
                          Deferred.succeed(lingering.reached, undefined),
                          Deferred.await(lingering.released),
                        ),
                  ),
                ),
                "lingering",
              ),
            );
          }),
        });
      }
      if (behavior === "tries-itself") {
        return Extension.make({
          activate: Effect.gen(function* () {
            const extensions = yield* SdkExtensions.Extensions;
            const tried = yield* Effect.flip(extensions.tryActivate(NodePath.basename(root)));
            yield* Command.handle(say, () => Effect.succeed(tried.message));
          }),
        });
      }
      if (behavior.startsWith("disables:")) {
        const target = ExtensionId.make(behavior.slice("disables:".length));
        return Extension.make({
          activate: Effect.gen(function* () {
            const extensions = yield* SdkExtensions.Extensions;
            seenHost = extensions;
            const refused = yield* Effect.flip(extensions.disableMissing(target));
            yield* Command.handle(say, () => Effect.succeed(refused.message));
          }),
        });
      }
      if (behavior === "throws") {
        const watch = SdkStream.make(`${NodePath.basename(root)}.watch`, {
          title: "Watch",
          input: Schema.Struct({}),
          item: Schema.String,
          access: "read",
        });
        return Extension.make({
          activate: Effect.andThen(
            Command.handle(say, (): Effect.Effect<string> => boom()),
            SdkStream.handle(watch, (): Stream.Stream<SdkStream.Sequenced<string>> => boom()),
          ),
        });
      }
      return Extension.make({ activate: Command.handle(say, () => Effect.succeed(behavior)) });
    }),
});

/**
 * A file system whose first watcher on each directory can be made to fail,
 * the way Node's recursive watcher does when a folder is deleted under it.
 */
let breakWatchers = Deferred.makeUnsafe<void>();

/**
 * The paths a watcher on a directory reports as soon as it starts, as macOS's
 * watcher reports writes made shortly before it started.
 */
let replayed = new Map<string, ReadonlyArray<string>>();

const reporters = new Set<(directory: string, path: string) => void>();

/** The watcher the host is given in place of the file system's, when set. */
let givenWatcher: ExtensionHost.ExtensionHostConfig["Service"]["watcher"];

/**
 * Reports a change to the watchers on `directory`, since macOS's watcher can
 * lose one made while another watcher in the process starts or stops.
 */
const changed = (directory: string, id: string) => {
  for (const report of reporters) report(directory, id);
};

const extraEvents = (directory: string, registered: () => void) =>
  Stream.merge(
    Stream.fromIterable(
      (replayed.get(directory) ?? []).map((path) => ({ _tag: "Update" as const, path })),
    ),
    Stream.callback<FileSystem.WatchEvent>((queue) => {
      const report = (changedIn: string, path: string) => {
        if (changedIn === directory) Queue.offerUnsafe(queue, { _tag: "Update", path });
      };
      return Effect.acquireRelease(
        Effect.sync(() => {
          reporters.add(report);
          registered();
        }),
        () => Effect.sync(() => reporters.delete(report)),
      );
    }),
  );

/**
 * Completed the next time the settings file is checked or the store returns a
 * row. Settings and the store take a stream's snapshot that way while holding
 * their write lock, so a write made once this completes lands after it.
 */
let reading: Deferred.Deferred<void> | undefined;
const noticeRead = () => {
  if (reading !== undefined) Deferred.doneUnsafe(reading, Effect.void);
};

/** Starts `subscription` and waits until it is taking its snapshot. */
const whileSnapshotting = <A, E, R>(subscription: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const read = yield* Deferred.make<void>();
    reading = read;
    const fiber = yield* Effect.forkChild(subscription);
    yield* Deferred.await(read);
    return fiber;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        reading = undefined;
      }),
    ),
  );
/**
 * The modification time `stat` reports for a path instead of its own. Folder
 * entries come without their type, as on a file system that does not say.
 */
let mtimes = new Map<string, Date>();

const fileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const broken = new Set<string>();
    return {
      ...fs,
      readDirectoryEntries: (path) =>
        Effect.map(fs.readDirectoryEntries(path), (entries) =>
          entries.map(({ name }) => ({ name, type: "Unknown" as const })),
        ),
      stat: (path) => {
        if (path.endsWith("settings.json")) noticeRead();
        return Effect.map(fs.stat(path), (info) => {
          const mtime = mtimes.get(path);
          return mtime === undefined ? info : { ...info, mtime: Option.some(mtime) };
        });
      },
      watch: (path, options) => {
        let starting = 2;
        const started = () => {
          starting -= 1;
          if (starting === 0) options?.onReady?.();
        };
        const events = Stream.merge(
          fs.watch(path, { ...options, onReady: started }),
          extraEvents(path, started),
        );
        if (broken.has(path)) return events;
        broken.add(path);
        const failure = Stream.unwrap(
          Effect.as(Deferred.await(breakWatchers), fs.watch(`${path}/gone`)),
        );
        return Stream.merge(events, failure, { haltStrategy: "either" });
      },
    };
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const secrets = new Map<string, string>();
const settings = () =>
  Settings.layer.pipe(
    Layer.provide(
      Layer.succeed(Settings.SettingsConfig, {
        layers: [
          {
            layer: "user",
            file: NodePath.join(home, "settings.json"),
            secrets: NodePath.join(home, "secrets"),
          },
        ],
      }),
    ),
    Layer.provide(
      Layer.succeed(Settings.SecretStore, {
        read: (path) => Effect.sync(() => secrets.get(path)),
        write: (path, value) => Effect.sync(() => void secrets.set(path, value)),
        remove: (path) => Effect.sync(() => void secrets.delete(path)),
      }),
    ),
  );

const devices = Devices.layer.pipe(
  Layer.provide(
    Layer.succeed(MachineIdentity.MachineIdentity, {
      id: Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(43)}`),
    }),
  ),
  Layer.provide(Layer.succeed(Devices.DevicesConfig, { file: "devices.json" })),
  Layer.provide(
    Layer.succeed(RemoteListener.RemoteListener, {
      listen: () => Effect.die("This test does not listen."),
    }),
  ),
  Layer.provide(
    Layer.succeed(Settings.SecretStore, {
      read: () => Effect.undefined,
      write: () => Effect.void,
      remove: () => Effect.void,
    }),
  ),
);

const links = Links.layer.pipe(
  Layer.provide(
    Layer.succeed(MachineIdentity.MachineIdentity, {
      id: Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(43)}`),
    }),
  ),
  Layer.provide(Layer.succeed(Links.LinksConfig, { file: "links.json" })),
  Layer.provide(
    Layer.succeed(RemoteDialer.RemoteDialer, {
      dial: () => Effect.die("This test does not dial."),
      leave: () => Effect.succeed("unreachable"),
    }),
  ),
  Layer.provide(
    Layer.succeed(Settings.SecretStore, {
      read: () => Effect.undefined,
      write: () => Effect.void,
      remove: () => Effect.void,
    }),
  ),
);

const kernel = (options?: {
  readonly database?: string;
  readonly loadedOnce?: boolean;
  readonly required?: ReadonlyArray<ExtensionId>;
  readonly disableAtStart?: { readonly id: ExtensionId; readonly reason: string };
  readonly stage?: (stage: "import" | "activate" | "unload", id: ExtensionId) => () => void;
}) =>
  ExtensionHost.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        Store.layer,
        settings(),
        Layer.succeed(Credentials.Credentials, Credentials.make("http://127.0.0.1:0/mcp", "")),
        devices,
        links,
      ),
    ),
    Layer.provide(
      SqliteClient.layer({
        filename: options?.database ?? ":memory:",
        transformResultNames: (name) => {
          noticeRead();
          return name;
        },
      }),
    ),
    Layer.provideMerge(Registry.layer),
    Layer.provide(
      Layer.succeed(ExtensionHost.ExtensionHostConfig, {
        sources: [
          { source: "builtin", directory: builtin(), loadedOnce: options?.loadedOnce ?? false },
          { source: "space", directory: space() },
        ],
        typechecker: { command: "tsc", args: [] },
        dataDirectory: NodePath.join(home, "data"),
        home,
        ...(givenWatcher === undefined ? {} : { watcher: givenWatcher }),
        ...(options?.required === undefined ? {} : { required: options.required }),
        ...(options?.disableAtStart === undefined
          ? {}
          : { disableAtStart: options.disableAtStart }),
        ...(options?.stage === undefined ? {} : { stage: options.stage }),
      }),
    ),
    Layer.provide(loader),
    Layer.provide(fileSystem),
  );

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | Commands.Commands
    | Credentials.Credentials
    | Devices.Devices
    | Streams.Streams
    | ExtensionHost.ExtensionHost
    | Settings.Settings
    | Store.Store
    | Start.Start
    | Scope.Scope
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(kernel()), Effect.scoped));

/** Runs `effect` on a kernel started when the clock reads `millis`. */
const startedAt = <A, E>(millis: number, effect: Parameters<typeof run<A, E>>[0]) =>
  run(Effect.andThen(TestClock.setTime(millis), effect).pipe(Effect.provide(TestClock.layer())));

/** What the kernel's clock reads instead of the time, until set back to undefined. */
let stoppedAt: number | undefined;

/** Runs `effect` on a kernel whose clock reads `stoppedAt` while it is set. */
const runStopped = <A, E>(effect: Parameters<typeof run<A, E>>[0]) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(kernel()),
      Effect.scoped,
      Effect.provideServiceEffect(
        Clock.Clock,
        Clock.clockWith((live) =>
          Effect.succeed<Clock.Clock>({
            currentTimeMillisUnsafe: () => stoppedAt ?? live.currentTimeMillisUnsafe(),
            currentTimeMillis: Effect.sync(() => stoppedAt ?? live.currentTimeMillisUnsafe()),
            currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
            currentTimeNanos: live.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: live.monotonicTimeNanos,
            sleep: (duration) => live.sleep(duration),
          }),
        ),
      ),
    ),
  );

/**
 * Runs `effect` with a clock whose 30 second sleeps, the time an import or activation is given, each wait
 * for `expire`, which ends the oldest one still waiting. Every other sleep is the live clock's.
 */
const withExtensionLimits = <A, E, R>(
  effect: (expire: Effect.Effect<void>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const limits = yield* Queue.unbounded<{ reached: Deferred.Deferred<void>; waiting: boolean }>();
    const expire: Effect.Effect<void> = Effect.flatMap(Queue.take(limits), (limit) =>
      limit.waiting ? Effect.asVoid(Deferred.succeed(limit.reached, undefined)) : expire,
    );
    return yield* effect(expire).pipe(
      Effect.provideServiceEffect(
        Clock.Clock,
        Clock.clockWith((live) =>
          Effect.succeed<Clock.Clock>({
            currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
            currentTimeMillis: live.currentTimeMillis,
            currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
            currentTimeNanos: live.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: live.monotonicTimeNanos,
            sleep: (duration) => {
              if (Duration.toMillis(duration) !== 30_000) return live.sleep(duration);
              const limit = { reached: Deferred.makeUnsafe<void>(), waiting: true };
              return Queue.offer(limits, limit).pipe(
                Effect.andThen(Deferred.await(limit.reached)),
                Effect.ensuring(
                  Effect.sync(() => {
                    limit.waiting = false;
                  }),
                ),
              );
            },
          }),
        ),
      ),
    );
  });

type Extensions = ReadonlyMap<string, ExtensionStatus>;
const Extensions = { none: (): Extensions => new Map() };

/** Waits until the extensions the host reports satisfy `predicate`. */
const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const host = yield* ExtensionHost.ExtensionHost;
    return yield* host.watch.pipe(
      Stream.scan(Extensions.none, (extensions, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(extensions);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      }),
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrElse(Extensions.none)),
    );
  });

const say = (id: string) =>
  Effect.gen(function* () {
    const commands = yield* Commands.Commands;
    return yield* commands.invoke(`${id}.say`, {}, { level: "full-access" });
  });

const setup = () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "host-"));
  NodeFS.mkdirSync(builtin());
  breakWatchers = Deferred.makeUnsafe<void>();
  replayed = new Map();
  reporters.clear();
  mtimes = new Map();
  secrets.clear();
  reading = undefined;
  stoppedAt = undefined;
  seenHost = undefined;
  holding = undefined;
  lingering = undefined;
  givenWatcher = undefined;
  loadedIds = [];
};

/** What `stream` gives after its first item, once `burst` ran with nothing read meanwhile. */
const afterFallingBehind = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  burst: Effect.Effect<void, unknown, R>,
) =>
  Effect.gen(function* () {
    const hold = yield* Deferred.make<void>();
    const seen = yield* Queue.unbounded<A>();
    yield* stream.pipe(
      Stream.runForEach((item) => Effect.andThen(Queue.offer(seen, item), Deferred.await(hold))),
      Effect.forkScoped,
    );
    yield* Queue.take(seen);
    yield* burst;
    yield* Deferred.succeed(hold, undefined);
    return yield* Queue.take(seen);
  }).pipe(Effect.scoped);

describe("ExtensionHost", () => {
  afterEach(() => {
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("runs another extension's command as the caller an extension names, only with the commands capability and never an admin one", async () => {
    setup();
    write(space(), "target", "caller");
    write(space(), "relay", "relays:target", ["commands"]);
    write(space(), "unallowed", "relays:target");
    write(space(), "missing", "relays:nowhere", ["commands"]);
    write(space(), "pairing", "admin");
    write(space(), "escalates", "relays:pairing@full-access", ["commands"]);
    write(space(), "impersonates", "relays:target@full-access@person", ["commands"]);

    const result = await run(
      Effect.all({
        relay: say("relay"),
        unallowed: say("unallowed"),
        missing: say("missing"),
        admin: say("escalates"),
        asPerson: say("impersonates"),
        byPerson: say("pairing"),
      }),
    );

    expect(result).toEqual({
      relay: JSON.stringify({ who: "automation", level: "read-only", extension: "relay" }),
      unallowed: "CallsNotAllowed",
      missing: "CommandNotFound",
      admin: "CommandNotAllowed",
      asPerson: "CallerRefused",
      byPerson: "ran",
    });
  });

  it("keeps the link, thread and level of the caller an extension runs a command for, so the link's fence still holds", async () => {
    setup();
    write(space(), "target", "caller");
    write(space(), "forwards", "forwards:target", ["commands"]);
    const link = Schema.decodeSync(DeviceId)(`ed25519:${"B".repeat(43)}`);
    const owner: Caller = { who: "person", level: "full-access" };
    const caller: Caller = {
      who: "agent",
      level: "auto",
      thread: "t1",
      origin: { link, label: "fsearch" },
    };

    const result = await run(
      Effect.gen(function* () {
        const paired = yield* Devices.Devices;
        const commands = yield* Commands.Commands;
        const machine = paired.forExtension({
          id: Schema.decodeSync(ExtensionId)("machines"),
          manifest: { name: "machines", version: "1", capabilities: ["devices"] },
        });
        const { code } = yield* machine.pair({ level: "full-access", by: owner, kind: "link" });
        yield* paired
          .admit(
            { key: link, binding: new Uint8Array(8), route: "direct", address: "a" },
            { _tag: "Redeem", code, name: "fsearch" },
            () => Effect.void,
          )
          .pipe(Effect.scoped);
        const unfenced = yield* commands.invoke(
          "forwards.say",
          {},
          { ...caller, level: "full-access" },
        );
        const fenced = yield* commands.invoke("forwards.say", {}, caller);
        return { unfenced: JSON.parse(String(unfenced)) as unknown, fenced };
      }),
    );

    expect(result).toEqual({
      unfenced: {
        who: "automation",
        level: "full-access",
        extension: "forwards",
        thread: "t1",
        origin: { link, label: "fsearch" },
      },
      fenced: "CommandFenced",
    });
  });

  it("keeps the whole caller on a call an extension makes for it, which stays the extension's", async () => {
    setup();
    write(space(), "target", "caller");
    write(space(), "for-links", "for-links");
    write(space(), "forwards", "forwards:target", ["commands"]);
    write(space(), "forwards-link", "forwards:for-links", ["commands"]);
    const device = Schema.decodeSync(DeviceId)(`ed25519:${"B".repeat(43)}`);

    const result = await run(
      Effect.gen(function* () {
        const paired = yield* Devices.Devices;
        const commands = yield* Commands.Commands;
        const machine = paired.forExtension({
          id: Schema.decodeSync(ExtensionId)("machines"),
          manifest: { name: "machines", version: "1", capabilities: ["devices"] },
        });
        const { code } = yield* machine.pair({
          level: "full-access",
          by: { who: "person", level: "full-access" },
          kind: "link",
        });
        yield* paired
          .admit(
            { key: device, binding: new Uint8Array(8), route: "direct", address: "a" },
            { _tag: "Redeem", code, name: "fsearch" },
            () => Effect.void,
          )
          .pipe(Effect.scoped);
        const client: Caller = { who: "person", level: "full-access", device };
        const linked: Caller = {
          ...client,
          who: "agent",
          origin: { link: device, label: "fsearch" },
        };
        const forClient = yield* commands.invoke("forwards.say", {}, client);
        const sent: Caller = { ...linked, thread: `${device}/t1`, sentForAgent: true };
        const forLinkedAgent = yield* commands.invoke("forwards.say", {}, sent);
        return {
          forClient: JSON.parse(String(forClient)) as unknown,
          forLinkedAgent: JSON.parse(String(forLinkedAgent)) as unknown,
          linkedMachine: yield* commands.invoke("for-links.say", {}, linked),
          throughAnExtension: yield* commands.invoke("forwards-link.say", {}, linked),
        };
      }),
    );

    expect(result).toEqual({
      forClient: { who: "automation", level: "full-access", extension: "forwards", device },
      forLinkedAgent: {
        who: "automation",
        level: "full-access",
        extension: "forwards",
        device,
        origin: { link: device, label: "fsearch" },
        thread: `${device}/t1`,
        sentForAgent: true,
      },
      linkedMachine: "ran",
      throughAnExtension: "CommandNotExposed",
    });
  });

  it("lets a space extension replace the built-in one with the same id, and gives it back", async () => {
    setup();
    write(builtin(), "notes", "built in");
    write(space(), "notes", "mine");

    const result = await run(
      Effect.gen(function* () {
        const replaced = yield* say("notes");
        NodeFS.rmSync(NodePath.join(space(), "notes"), { recursive: true });
        changed(space(), "notes");
        yield* until((extensions) => extensions.get("notes")?.source === "builtin");
        return { replaced, restored: yield* say("notes") };
      }),
    );

    expect(result).toEqual({ replaced: "mine", restored: "built in" });
  });

  it("keeps the last good version when a newer one cannot load or activate", async () => {
    setup();
    write(space(), "notes", "v1");

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const status = Effect.map(host.list, (all) => all.find((entry) => entry.id === "notes"));

        write(space(), "notes", "broken");
        changed(space(), "notes");
        yield* until((extensions) => extensions.get("notes")?.error === "Could not load it.");
        const afterBroken = { answer: yield* say("notes"), state: (yield* status)?.state };

        write(space(), "notes", "refuses");
        changed(space(), "notes");
        yield* until(
          (extensions) => extensions.get("notes")?.error?.startsWith("Activation failed") === true,
        );
        const afterRefusal = { answer: yield* say("notes"), state: (yield* status)?.state };

        write(space(), "notes", "v2");
        changed(space(), "notes");
        yield* until((extensions) => extensions.get("notes")?.error === undefined);
        const afterFix = { answer: yield* say("notes"), error: (yield* status)?.error };

        return { afterBroken, afterRefusal, afterFix };
      }),
    );

    expect(result).toEqual({
      afterBroken: { answer: "v1", state: "active" },
      afterRefusal: { answer: "v1", state: "active" },
      afterFix: { answer: "v2", error: undefined },
    });
  });

  it("keeps a release's built-ins when an upgrade replaces their files, and still reloads the space's", async () => {
    setup();
    write(builtin(), "notes", "v1");
    write(space(), "mine", "v1");
    backdate(builtin(), "notes");
    backdate(space(), "mine");
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const before = yield* say("notes");
        write(builtin(), "notes", "v2");
        changed(builtin(), "notes");
        for (const generation of [2, 3]) {
          write(space(), "mine", `v${generation}`);
          changed(space(), "mine");
          yield* until((extensions) => extensions.get("mine")?.generation === generation);
        }
        return { before, after: yield* say("notes"), mine: yield* say("mine") };
      }).pipe(Effect.provide(kernel({ loadedOnce: true })), Effect.scoped),
    );
    expect(result).toEqual({ before: "v1", after: "v1", mine: "v3" });
  });

  it("starts without waiting for a watcher it was given, and loads what changed before that watcher was ready", async () => {
    setup();
    write(space(), "notes", "v1");
    const ready = Deferred.makeUnsafe<void>();
    givenWatcher = (_directory, options) =>
      Stream.unwrap(
        Deferred.await(ready).pipe(
          Effect.andThen(Effect.sync(() => options.onReady?.())),
          Effect.as(Stream.never),
        ),
      );

    const result = await run(
      Effect.gen(function* () {
        const atStart = yield* say("notes");
        write(space(), "notes", "v2");
        yield* Deferred.succeed(ready, undefined);
        yield* until((extensions) => extensions.get("notes")?.generation === 2);
        return { atStart, afterReady: yield* say("notes") };
      }),
    );

    expect(result).toEqual({ atStart: "v1", afterReady: "v2" });
  });

  it("restarts a watcher it was given that fails once ready, and loads what changed before the restart", async () => {
    setup();
    write(space(), "notes", "v1");
    let spaceWatches = 0;
    const restart = Deferred.makeUnsafe<void>();
    givenWatcher = (directory, options) => {
      const ready = Effect.sync(() => options.onReady?.());
      if (directory !== space()) return Stream.unwrap(Effect.as(ready, Stream.never));
      spaceWatches += 1;
      if (spaceWatches === 1) {
        return Stream.unwrap(
          Effect.as(
            ready,
            Stream.fail(
              PlatformError.systemError({
                module: "FileSystem",
                _tag: "Unknown",
                method: "watch",
                pathOrDescriptor: directory,
                description: "The watch worker exited.",
              }),
            ),
          ),
        );
      }
      return Stream.unwrap(
        Deferred.await(restart).pipe(
          Effect.andThen(Effect.sync(() => write(space(), "notes", "v2"))),
          Effect.andThen(ready),
          Effect.as(Stream.never),
        ),
      );
    };

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const generation = Effect.map(
          host.list,
          (all) => all.find((status) => status.id === "notes")?.generation,
        );
        const atStart = yield* generation;
        yield* Deferred.succeed(restart, undefined);
        yield* until((extensions) => extensions.get("notes")?.generation === 2);
        const said = yield* say("notes");
        return { atStart, said, afterRestart: yield* generation };
      }),
    );

    expect(result).toEqual({ atStart: 1, said: "v2", afterRestart: 2 });
  });

  it("keeps noticing changes after its file watcher fails", async () => {
    setup();
    write(space(), "notes", "before");

    const result = await run(
      Effect.gen(function* () {
        yield* Deferred.succeed(breakWatchers, undefined);
        write(space(), "notes", "after");
        write(space(), "added", "new");
        yield* until(
          (extensions) =>
            extensions.get("added")?.state === "active" &&
            extensions.get("notes")?.generation === 2,
        );
        return { notes: yield* say("notes"), added: yield* say("added") };
      }),
    );

    expect(result).toEqual({ notes: "after", added: "new" });
  });

  it("reloads an extension for its own files, not for node_modules, dot-folders or files it already loaded", async () => {
    setup();
    write(space(), "notes", "v1");
    write(space(), "other", "v1");
    const cache = NodePath.join(space(), "notes", "node_modules", ".vite", "vitest");
    const dotFolder = NodePath.join(space(), "notes", ".cache");
    NodeFS.mkdirSync(cache, { recursive: true });
    NodeFS.mkdirSync(dotFolder);
    const nested = NodePath.join(space(), "notes", "src", "index.ts");
    NodeFS.mkdirSync(NodePath.dirname(nested));
    NodeFS.writeFileSync(nested, "a");
    backdate(space(), "notes");
    backdate(space(), "other");
    replayed.set(space(), ["space", "notes", "notes/extension.json", "notes/behavior"]);

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        NodeFS.writeFileSync(NodePath.join(cache, "results.json"), "{}");
        NodeFS.writeFileSync(NodePath.join(dotFolder, "entry"), "cached");
        write(space(), "other", "v2");
        changed(space(), "other");
        yield* until((extensions) => extensions.get("other")?.generation === 2);
        const afterTools = (yield* host.list).find((status) => status.id === "notes")?.generation;
        NodeFS.writeFileSync(nested, "b");
        changed(space(), "notes");
        write(space(), "other", "v3");
        changed(space(), "other");
        yield* until((extensions) => extensions.get("other")?.generation === 3);
        const afterNested = (yield* host.list).find((status) => status.id === "notes")?.generation;
        write(space(), "notes", "v2");
        changed(space(), "notes");
        yield* until(
          (extensions) => extensions.get("notes")?.generation === (afterNested ?? 0) + 1,
        );
        return { afterTools, afterNested, afterSource: yield* say("notes") };
      }),
    );

    expect(result).toEqual({ afterTools: 1, afterNested: 2, afterSource: "v2" });
  });

  it("keeps a built-in running across desktop view edits and reloads its kernel code", async () => {
    setup();
    write(builtin(), "notes", "v1");
    write(builtin(), "other", "v1");
    const views = NodePath.join(builtin(), "notes", "views");
    NodeFS.mkdirSync(views);
    backdate(builtin(), "notes");
    backdate(builtin(), "other");
    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        NodeFS.writeFileSync(NodePath.join(views, "list.js"), "render()");
        changed(builtin(), "notes/views/list.js");
        changed(builtin(), "notes");
        write(builtin(), "other", "changed");
        changed(builtin(), "other");
        yield* until((extensions) => extensions.get("other")?.generation === 2);
        const afterView = (yield* host.list).find((entry) => entry.id === "notes")?.generation;
        write(builtin(), "notes", "updated");
        changed(builtin(), "notes");
        yield* until((extensions) => extensions.get("notes")?.generation === (afterView ?? 0) + 1);
        return { afterView, afterCode: yield* say("notes") };
      }),
    );
    expect(result).toEqual({ afterView: 1, afterCode: "updated" });
  });

  it("reloads an extension one of whose files changed within a timestamp tick of when its files were read, though nothing looks different", async () => {
    setup();
    write(space(), "racy", "v1");
    write(space(), "settled", "v1");
    replayed.set(space(), ["racy/behavior", "settled/behavior"]);
    const now = Date.now() - 60_000;
    stoppedAt = now;
    for (const [id, behavior] of [
      ["racy", now - 10],
      ["settled", now - 11],
    ] as const) {
      mtimes.set(NodePath.join(space(), id, "extension.json"), new Date(now - 11));
      mtimes.set(NodePath.join(space(), id, "behavior"), new Date(behavior));
    }

    const result = await runStopped(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        stoppedAt = undefined;
        changed(space(), "racy");
        changed(space(), "settled");
        write(space(), "late", "v1");
        changed(space(), "late");
        yield* until((extensions) => extensions.get("late")?.state === "active");
        const all = yield* host.list;
        const generation = (id: string) => all.find((status) => status.id === id)?.generation;
        return { racy: generation("racy"), settled: generation("settled") };
      }),
    );

    expect(result.settled).toBe(1);
    expect(result.racy).toBeGreaterThan(1);
  });

  it("reports an extension that never loaded or whose load crashed without stopping the others", async () => {
    setup();
    write(builtin(), "crashes", "dies");
    write(space(), "bad", "broken");
    write(space(), "good", "fine");
    write(space(), "outside", "fine");
    NodeFS.writeFileSync(
      NodePath.join(space(), "outside", "extension.json"),
      JSON.stringify({ name: "outside", version: "1.0.0", entry: "../good/behavior" }),
    );

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const all = yield* host.list;
        const states = all.map((entry) => `${entry.id}:${entry.state}`).toSorted();
        const outside = all.find((entry) => entry.id === "outside")?.error;
        const crashed = all.find((entry) => entry.id === "crashes")?.error;
        const bad = all.find((entry) => entry.id === "bad");
        return {
          states,
          bad: [bad?.name, bad?.version],
          outside,
          crashed: crashed?.includes("The loader crashed."),
          good: yield* say("good"),
        };
      }),
    );

    expect(result).toEqual({
      states: ["bad:failed", "crashes:failed", "good:active", "outside:failed"],
      bad: ["bad", "1.0.0"],
      outside: "extension.json is invalid: its entry must be a file inside the extension's folder.",
      crashed: true,
      good: "fine",
    });
  });

  it("tells an extension the kernel has started once every extension it started with is active", async () => {
    setup();
    write(builtin(), "early", "after-start");
    write(builtin(), "late", "hello");
    write(space(), "later", "hello");

    const result = await run(say("early"));

    expect(result).toBe("early late later");
  });

  it("tries an activation apart from the live one, with a store and settings of its own", async () => {
    setup();
    write(space(), "counter", "counter");

    const result = await run(
      Effect.gen(function* () {
        const before = yield* say("counter");
        const tried = yield* Effect.result(tryActivate("counter"));
        return { before, tried: tried._tag, after: yield* say("counter") };
      }),
    );

    expect(result).toEqual({ before: "1", tried: "Success", after: "1" });
  });

  it("refuses a trial an extension starts while it activates, instead of waiting for itself", async () => {
    setup();
    write(space(), "selfish", "tries-itself");

    const answer = await run(say("selfish"));

    expect(answer).toBe(
      "selfish tried to activate selfish while activating. Try it from a command instead.",
    );
  });

  it("refuses to disable a missing extension while one activates, live or on trial, instead of waiting for itself or disabling it", async () => {
    setup();
    write(space(), "meddler", "disables:later");

    const result = await run(
      Effect.gen(function* () {
        const live = yield* say("meddler");
        const trial = yield* Effect.result(tryActivate("meddler"));
        write(space(), "later", "loaded");
        changed(space(), "later");
        yield* until((extensions) => extensions.has("later"));
        const host = yield* ExtensionHost.ExtensionHost;
        const later = (yield* host.list).find(({ id }) => id === "later");
        return { live, trial: trial._tag, later: later?.state };
      }),
    );

    expect(result).toEqual({
      live: "meddler tried to disable later while activating. Try it from a command instead.",
      trial: "Success",
      later: "active",
    });
  });

  it("gives up on a trial that does not finish activating", async () => {
    setup();
    write(space(), "slow", "slow");

    const reason = await run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        holding = started;
        const trial = yield* Effect.forkChild(Effect.flip(tryActivate("slow")));
        yield* Deferred.await(started);
        yield* TestClock.adjust("10 seconds");
        return (yield* Fiber.join(trial)).message;
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(reason).toBe("Activation did not finish within 10 seconds.");
  });

  const stalls = [
    { behavior: "slow-import", stage: "Import" },
    { behavior: "slow", stage: "Activation" },
  ];

  it.each(stalls)("startup continues after $stage timeout", async ({ behavior, stage }) => {
    setup();
    write(space(), "slow", behavior);
    backdate(space(), "slow");

    const result = await Effect.runPromise(
      withExtensionLimits((expire) =>
        Effect.gen(function* () {
          const begun = yield* Deferred.make<void>();
          holding = begun;
          const starting = yield* Effect.forkChild(
            Layer.buildWithScope(kernel(), yield* Effect.scope),
          );
          yield* Deferred.await(begun);
          holding = undefined;
          yield* expire;
          const started = yield* Fiber.join(starting);
          return yield* Effect.gen(function* () {
            const host = yield* ExtensionHost.ExtensionHost;
            write(space(), "notes", "loaded");
            changed(space(), "notes");
            yield* until((extensions) => extensions.get("notes")?.state === "active");
            const slow = (yield* host.list).find((status) => status.id === "slow");
            return { state: slow?.state, error: slow?.error, later: yield* say("notes") };
          }).pipe(Effect.provide(started));
        }),
      ).pipe(Effect.scoped),
    );

    expect(result).toEqual({
      state: "failed",
      error: `${stage} did not finish within 30 seconds.`,
      later: "loaded",
    });
  });

  it.each(stalls)("reload keeps working after $stage timeout", async ({ behavior, stage }) => {
    setup();
    write(space(), "slow", "slow");
    write(space(), "other", "v1");
    backdate(space(), "slow");
    backdate(space(), "other");
    givenWatcher = (directory, options) => extraEvents(directory, () => options.onReady?.());

    const result = await Effect.runPromise(
      withExtensionLimits((expire) =>
        Effect.gen(function* () {
          const begun = yield* Deferred.make<void>();
          holding = begun;
          write(space(), "slow", behavior);
          backdate(space(), "slow", 1_800_000);
          changed(space(), "slow");
          yield* Deferred.await(begun);
          holding = undefined;
          yield* expire;
          const seen = yield* until((extensions) => extensions.get("slow")?.error !== undefined);
          const slow = seen.get("slow");
          write(space(), "other", "v2");
          changed(space(), "other");
          yield* until((extensions) => extensions.get("other")?.generation === 2);
          return {
            state: slow?.state,
            error: slow?.error,
            kept: yield* say("slow"),
            other: yield* say("other"),
          };
        }).pipe(Effect.provide(kernel()), Effect.scoped),
      ),
    );

    expect(result).toEqual({
      state: "active",
      error: `${stage} did not finish within 30 seconds.`,
      kept: "done",
      other: "v2",
    });
  });

  it("warns about an extension still unloading after 10 seconds, counting what it added to its scope after it activated, and never about one that finished", async () => {
    setup();
    write(space(), "lingers", "lingers");
    write(space(), "prompt", "prompt");
    const warnings: Array<string> = [];
    const warned = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });

    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const host = yield* Layer.buildWithScope(kernel(), scope);
        yield* Effect.provide(say("lingers"), host);
        const reached = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        lingering = { reached, released };
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* Deferred.await(reached);
        yield* TestClock.adjust("10 seconds");
        const afterTen = [...warnings];
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(closing);
        yield* TestClock.adjust("1 minute");
        return { afterTen, all: [...warnings] };
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), Logger.layer([warned])))),
    );

    expect(seen).toEqual({
      afterTen: ["Extension lingers has been unloading for 10 seconds."],
      all: ["Extension lingers has been unloading for 10 seconds."],
    });
  });

  it("turns a handler that throws before returning into a failure of its command or stream", async () => {
    setup();
    write(space(), "thrower", "throws");

    const result = await run(
      Effect.gen(function* () {
        const command = yield* Effect.flip(say("thrower"));
        const streams = yield* Streams.Streams;
        const stream = yield* Effect.flip(
          Stream.runDrain(
            streams.subscribe({ id: "thrower.watch", input: {} }, { level: "read-only" }),
          ),
        );
        return { command: command.message, stream: stream.message };
      }),
    );

    expect(result).toEqual({
      command: "thrower.say failed: it crashed: Error: boom",
      stream: "thrower.watch failed: it crashed: Error: boom",
    });
  });

  it("resumes settings changes after the latest sequence with only what is new", async () => {
    setup();
    write(space(), "chooser", "setting");

    const result = await run(
      Effect.gen(function* () {
        const chooser = (yield* Settings.Settings).forExtension({
          id: Schema.decodeSync(ExtensionId)("chooser"),
          manifest: { name: "chooser", version: "1.0.0" },
        });
        const [snapshot] = yield* yield* Stream.toPull(chooser.changes(undefined));
        const resumed = yield* whileSnapshotting(
          Stream.runHead(chooser.changes(snapshot.sequence)),
        );
        yield* chooser.set("chooser.choice", "b", "user");
        return { snapshot, next: yield* Fiber.join(resumed) };
      }),
    );

    expect(result).toMatchObject({
      snapshot: { item: { _tag: "Snapshot" } },
      next: Option.some({
        sequence: result.snapshot.sequence + 1,
        item: { _tag: "Changed", setting: { value: "b" } },
      }),
    });
  });

  it("publishes no settings snapshot for an event that changed none of an extension's files", async () => {
    setup();
    write(space(), "chooser", "setting");
    write(space(), "other", "v1");
    backdate(space(), "chooser");
    backdate(space(), "other");

    const next = await run(
      Effect.gen(function* () {
        const chooser = (yield* Settings.Settings).forExtension({
          id: Schema.decodeSync(ExtensionId)("chooser"),
          manifest: { name: "chooser", version: "1.0.0" },
        });
        const pull = yield* Stream.toPull(chooser.changes(undefined));
        yield* pull;
        changed(space(), "chooser");
        write(space(), "other", "v2");
        changed(space(), "other");
        yield* until((extensions) => extensions.get("other")?.generation === 2);
        yield* chooser.set("chooser.choice", "b", "user");
        const [item] = yield* pull;
        return item.item._tag;
      }),
    );

    expect(next).toBe("Changed");
  });

  it("replaces a setting only while it saves what the caller expects and this version reads all of the value", async () => {
    setup();
    write(space(), "chooser", "fields");

    const result = await run(
      Effect.gen(function* () {
        const id = "chooser.look";
        const chooser = (yield* Settings.Settings).forExtension({
          id: Schema.decodeSync(ExtensionId)("chooser"),
          manifest: { name: "chooser", version: "1.0.0" },
        });
        const replace = (expected: unknown, value: unknown) =>
          chooser.replace(id, "user", expected, value);
        return {
          first: yield* replace(undefined, { dark: "a" }),
          stale: yield* replace(undefined, { dark: "b" }),
          newer: yield* replace({ dark: "a" }, { dark: "b", contrast: "high" }),
          kept: (yield* chooser.layered).map(({ layer, state }) => [layer, state.id, state.value]),
          removed: yield* replace({ dark: "a" }, undefined),
          left: (yield* chooser.inspect(id, "user")).layer,
        };
      }),
    );

    expect(result).toEqual({
      first: "saved",
      stale: "changed",
      newer: "unreadable",
      kept: [["user", "chooser.look", { dark: "a" }]],
      removed: "saved",
      left: "default",
    });
  });

  it("refuses to sync a setting with a secret or one that belongs to a machine", async () => {
    setup();
    write(space(), "chooser", "synced-secret");
    write(space(), "other", "synced-machine");

    const errors = await run(
      Effect.map(
        until((extensions) => ["chooser", "other"].every((id) => extensions.get(id)?.error)),
        (extensions) => ["chooser", "other"].map((id) => extensions.get(id)?.error),
      ),
    );

    for (const error of errors) {
      expect(error).toContain("a setting with secrets or for one machine can't sync");
    }
  });

  it("reads a settings file changed outside the kernel, however long it had stayed the same before", async () => {
    setup();
    write(space(), "chooser", "setting");
    const file = NodePath.join(home, "settings.json");
    NodeFS.writeFileSync(file, `{"chooser.choice":"b"}`);
    const anHourAgo = new Date(Date.now() - 3_600_000);
    NodeFS.utimesSync(file, anHourAgo, anHourAgo);

    const result = await run(
      Effect.gen(function* () {
        const chooser = (yield* Settings.Settings).forExtension({
          id: Schema.decodeSync(ExtensionId)("chooser"),
          manifest: { name: "chooser", version: "1.0.0" },
        });
        const before = [
          yield* chooser.read("chooser.choice"),
          yield* chooser.read("chooser.choice"),
        ];
        NodeFS.writeFileSync(file, `{"chooser.choice":"c"}`);
        return { before, after: yield* chooser.read("chooser.choice") };
      }),
    );

    expect(result).toEqual({ before: ["b", "b"], after: "c" });
  });

  it("sends a fresh settings snapshot to a client resuming after a restart", async () => {
    setup();
    write(space(), "chooser", "setting");
    const chooser = Settings.Settings.useSync((service) =>
      service.forExtension({
        id: Schema.decodeSync(ExtensionId)("chooser"),
        manifest: { name: "chooser", version: "1.0.0" },
      }),
    );
    const seen = await startedAt(
      0,
      Effect.gen(function* () {
        const [snapshot] = yield* yield* Stream.toPull((yield* chooser).changes(undefined));
        return snapshot.sequence;
      }),
    );
    NodeFS.writeFileSync(NodePath.join(home, "settings.json"), `{"chooser.choice":"b"}`);
    const resumed = await startedAt(
      60_000,
      Effect.gen(function* () {
        const choices = yield* chooser;
        const first = yield* whileSnapshotting(Stream.runHead(choices.changes(seen)));
        yield* choices.set("chooser.choice", "c", "user");
        return yield* Fiber.join(first);
      }),
    );

    expect(resumed).toMatchObject(
      Option.some({
        item: { _tag: "Snapshot", settings: [{ id: "chooser.choice", value: "b" }] },
      }),
    );
  });

  it("resumes a collection watch after the latest sequence with only what is new", async () => {
    setup();

    const result = await run(
      Effect.gen(function* () {
        const storage = (yield* Store.Store).forExtension(Schema.decodeSync(ExtensionId)("keeper"));
        yield* storage.declare("docs", []);
        yield* storage.put("docs", "a", 1, { id: "a" });
        const resumed = yield* whileSnapshotting(Stream.runHead(storage.watch("docs", {}, 1)));
        yield* storage.put("docs", "b", 1, { id: "b" });
        return yield* Fiber.join(resumed);
      }),
    );

    expect(result).toEqual(
      Option.some({ sequence: 2, item: { _tag: "Put", document: { id: "b" } } }),
    );
  });

  it("starts a collection watch that only wants changes with an empty snapshot", async () => {
    setup();

    const result = await run(
      Effect.gen(function* () {
        const storage = (yield* Store.Store).forExtension(Schema.decodeSync(ExtensionId)("keeper"));
        yield* storage.declare("docs", []);
        yield* storage.put("docs", "a", 1, { id: "a" });
        return yield* Stream.runHead(storage.watch("docs", {}, undefined, true));
      }),
    );

    expect(result).toEqual(Option.some({ sequence: 1, item: { _tag: "Snapshot", documents: [] } }));
  });

  it("gives a watcher of extensions, of a collection or of settings that falls behind a fresh snapshot instead of an ever longer queue", async () => {
    setup();
    write(space(), "counter", "counter");
    write(space(), "notes", "v1");
    write(space(), "chooser", "setting");
    backdate(space(), "chooser");
    const notes = Schema.decodeSync(ExtensionId)("notes");

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const storage = (yield* Store.Store).forExtension(Schema.decodeSync(ExtensionId)("keeper"));
        const chooser = (yield* Settings.Settings).forExtension({
          id: Schema.decodeSync(ExtensionId)("chooser"),
          manifest: { name: "chooser", version: "1.0.0" },
        });
        yield* storage.declare("docs", []);
        return {
          extensions: yield* afterFallingBehind(
            host.watch,
            Effect.forEach(
              Array.from({ length: 300 }, (_, index) => index % 2 === 1),
              (enabled) =>
                seenHost === undefined
                  ? Effect.die("No extension saw the host.")
                  : seenHost.setEnabled(notes, enabled),
              { discard: true },
            ),
          ),
          collection: yield* afterFallingBehind(
            storage.watch("docs", {}, undefined),
            Effect.forEach(
              Array.from({ length: 300 }, (_, index) => `doc${index}`),
              (id) => storage.put("docs", id, 1, { id }),
              { discard: true },
            ),
          ),
          settings: yield* afterFallingBehind(
            chooser.changes(undefined),
            Effect.forEach(
              Array.from({ length: 300 }, (_, index) => `choice${index}`),
              (choice) => chooser.set("chooser.choice", choice, "user"),
              { discard: true },
            ),
          ),
        };
      }),
    );

    expect(result).toMatchObject({
      extensions: { _tag: "Snapshot" },
      collection: { sequence: 300, item: { _tag: "Snapshot" } },
      settings: {
        item: { _tag: "Snapshot", settings: [{ id: "chooser.choice", value: "choice299" }] },
      },
    });
  });

  it("lets a client narrow its transport's caller but never widen it or take another name", async () => {
    setup();
    write(space(), "echo", "caller");
    const transport: Caller = { who: "bot", level: "auto", thread: "t1" };
    const result = await withShortFolder((folder) => {
      const socket = NodePath.join(folder, "kernel.sock");
      const served = Rpc.layer.pipe(
        Layer.provide(Layer.succeed(Rpc.TransportCaller, transport)),
        Layer.provide(
          Layer.succeed(MachineIdentity.MachineIdentity, {
            id: Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(43)}`),
          }),
        ),
        Layer.provide(
          Layer.succeed(KernelProcess.KernelProcess, {
            info: Effect.succeed({ version: "0.0.0", pid: 1, startedAt: 0 }),
            stop: Effect.void,
          }),
        ),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(serialization),
        Layer.provide(NodeSocketServer.layer({ path: socket })),
      );
      const connection = RpcClient.layerProtocolSocket().pipe(
        Layer.provide(serialization),
        Layer.provide(NodeSocket.layerNet({ path: socket })),
      );

      return run(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(KernelRpcs);
          const as = (caller?: Caller) =>
            Effect.map(
              client["command.invoke"]({ id: "echo.say", input: {}, ...(caller && { caller }) }),
              (output) => JSON.parse(String(output)) as unknown,
            );
          return {
            unnamed: yield* as(),
            wider: yield* as({ who: "person", level: "full-access", thread: "t2" }),
            narrower: yield* as({ who: "person", level: "read-only" }),
          };
        }).pipe(Effect.provide(connection), Effect.provide(served)),
      );
    });

    expect(result).toEqual({
      unnamed: transport,
      wider: transport,
      narrower: { ...transport, level: "read-only" },
    });
  });

  it("isolates extensions added from Git at every start, after the kernel is ready, and lists those that are off by then", async () => {
    setup();
    for (const id of ["mine", "on", "off"]) write(space(), id, "counter");
    const db = NodePath.join(home, "state.db");
    isolatedIds = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = (yield* Store.Store).forExtension(ExtensionId.make("extensions"));
        for (const id of ["on", "off"]) yield* store.put(SdkExtensions.SOURCES, id, 1, {});
        yield* seenHost!.setEnabled(ExtensionId.make("off"), false);
      }).pipe(Effect.provide(kernel({ database: db })), Effect.scoped),
    );
    expect(isolatedIds).toEqual([]);

    loadedIds = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const [mine, off] = yield* host.list;
        expect(mine).toMatchObject({ id: "mine", state: "active" });
        expect(mine).not.toHaveProperty("isolation");
        expect(off).toMatchObject({ id: "off", state: "disabled", isolation: "node" });
        yield* host.watch.pipe(
          Stream.filter((event) => event._tag === "Updated" && event.status.id === "on"),
          Stream.runHead,
        );
      }).pipe(Effect.provide(kernel({ database: db })), Effect.scoped),
    );
    expect(loadedIds).toEqual(["mine", "on"]);
    expect(isolatedIds).toEqual(["on"]);
  });

  it("says what holds the process that runs, not what could hold one by now", async () => {
    setup();
    write(space(), "on", "counter");
    await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const { setEnabled } = seenHost!;
        const on = ExtensionId.make("on");
        const store = (yield* Store.Store).forExtension(ExtensionId.make("extensions"));
        yield* store.put(SdkExtensions.SOURCES, "on", 1, {});
        yield* setEnabled(on, false);
        yield* setEnabled(on, true);
        const status = Effect.map(host.list, (all) => all.find(({ id }) => id === "on"));
        expect(yield* status).toMatchObject({ state: "active", isolation: "node" });
        heldBy = "system";
        yield* Effect.addFinalizer(() => Effect.sync(() => (heldBy = "node")));
        const refused = yield* Effect.forkChild(
          host.watch.pipe(
            Stream.filter((event) => event._tag === "Updated" && event.status.error !== undefined),
            Stream.runHead,
          ),
          { startImmediately: true },
        );
        write(space(), "on", "broken");
        yield* Fiber.join(refused);
        expect(yield* status).toMatchObject({ state: "active", isolation: "node" });
        yield* setEnabled(on, false);
        write(space(), "on", "counter");
        yield* setEnabled(on, true);
        expect(yield* status).toMatchObject({ state: "active", isolation: "system" });
      }).pipe(Effect.provide(kernel()), Effect.scoped),
    );
  });

  it("tries a version from another folder apart from the kernel, whatever became of the extension meanwhile", async () => {
    setup();
    write(space(), "greet", "counter");
    write(NodePath.join(home, "staged"), "greet", "hello");
    const staged = NodePath.join(home, "staged", "greet");
    const id = ExtensionId.make("greet");
    const refusals = await run(
      Effect.gen(function* () {
        loadedIds = [];
        isolatedIds = [];
        yield* seenHost!.tryActivate(id, NodePath.join(space(), "greet"));
        expect(isolatedIds).toEqual([]);
        yield* seenHost!.tryActivate(id, staged);
        expect(isolatedIds).toEqual(["greet"]);
        yield* seenHost!.setEnabled(id, false);
        const off = yield* Effect.flip(seenHost!.tryActivate(id, staged));
        NodeFS.rmSync(NodePath.join(space(), "greet"), { recursive: true });
        const gone = yield* Effect.flip(seenHost!.tryActivate(id, staged));
        return [off.message, gone.message];
      }),
    );
    expect(refusals).toEqual([
      expect.stringContaining("greet is off, so its new version was not run."),
      "No extension named greet.",
    ]);
    expect(isolatedIds).toEqual(["greet", "greet"]);
  });

  it("disables a blamed space extension before importing it, leaves required and built-in ones alone, and clears its reason on enable", async () => {
    setup();
    write(space(), "bad", "hello");
    write(space(), "good", "counter");
    write(space(), "req", "hello");
    write(builtin(), "core", "hello");
    const db = NodePath.join(home, "state.db");
    const badId = ExtensionId.make("bad");
    const reqId = ExtensionId.make("req");
    const coreId = ExtensionId.make("core");
    const reason =
      "Turned off because it blocked the kernel for 30 seconds while activating. Fix it, then turn it on again.";

    const first = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        return {
          bad: (yield* host.list).find(({ id }) => id === "bad"),
          imported: [...loadedIds],
        };
      }).pipe(
        Effect.provide(
          kernel({ database: db, required: [reqId], disableAtStart: { id: badId, reason } }),
        ),
        Effect.scoped,
      ),
    );

    expect(first.imported).not.toContain("bad");
    expect(first.bad).toMatchObject({ state: "disabled", enabled: false, error: reason });

    loadedIds = [];
    seenHost = undefined;
    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const beforeEnable = (yield* host.list).find(({ id }) => id === "bad");
        const enabled = yield* seenHost!.setEnabled(badId, true);
        return { beforeEnable, enabled, afterSay: yield* say("bad") };
      }).pipe(Effect.provide(kernel({ database: db, required: [reqId] })), Effect.scoped),
    );

    expect(second.beforeEnable).toMatchObject({ state: "disabled", enabled: false, error: reason });
    expect(second.enabled).toMatchObject({ state: "active", enabled: true });
    expect(second.enabled.error).toBeUndefined();
    expect(second.afterSay).toBe("hello");

    const third = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        return (yield* host.list).find(({ id }) => id === "bad");
      }).pipe(Effect.provide(kernel({ database: db, required: [reqId] })), Effect.scoped),
    );
    expect(third).toMatchObject({ state: "active", enabled: true });
    expect(third?.error).toBeUndefined();

    const untouched = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        return (yield* host.list).find(({ id }) => id === "req");
      }).pipe(
        Effect.provide(
          kernel({ database: db, required: [reqId], disableAtStart: { id: reqId, reason } }),
        ),
        Effect.scoped,
      ),
    );
    expect(untouched).toMatchObject({ state: "active", enabled: true });
    expect(untouched?.error).toBeUndefined();

    const builtinUntouched = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        return (yield* host.list).find(({ id }) => id === "core");
      }).pipe(
        Effect.provide(
          kernel({ database: db, required: [reqId], disableAtStart: { id: coreId, reason } }),
        ),
        Effect.scoped,
      ),
    );
    expect(builtinUntouched).toMatchObject({ state: "active", enabled: true });
    expect(builtinUntouched?.error).toBeUndefined();
  });

  it("marks import, activate, trial activate and unload stages around extension lifecycle", async () => {
    setup();
    write(space(), "worker", "counter");
    const events: Array<string> = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tryActivate("worker");
      }).pipe(
        Effect.provide(
          kernel({
            stage: (kind, id) => {
              events.push(`enter:${kind}:${id}`);
              return () => {
                events.push(`leave:${kind}:${id}`);
              };
            },
          }),
        ),
        Effect.scoped,
      ),
    );

    expect(events).toEqual([
      "enter:import:worker",
      "leave:import:worker",
      "enter:activate:worker",
      "leave:activate:worker",
      "enter:import:worker",
      "leave:import:worker",
      "enter:activate:worker",
      "leave:activate:worker",
      "enter:unload:worker",
      "leave:unload:worker",
    ]);
  });
});
