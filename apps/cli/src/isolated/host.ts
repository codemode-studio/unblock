import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Readable } from "node:stream";

import { Caller } from "@unblock/contracts/caller";
import { CommandDescriptor, CommandFailed, CommandInputInvalid } from "@unblock/contracts/command";
import {
  SettingDescriptor,
  SettingInvalid,
  SettingsPageDescriptor,
  SettingsSectionDescriptor,
} from "@unblock/contracts/setting";
import {
  StreamDescriptor,
  StreamEnded,
  StreamFailed,
  StreamInputInvalid,
} from "@unblock/contracts/stream";
import { Theme as ThemeDescriptor } from "@unblock/contracts/theme";
import { ExtensionLoader } from "@unblock/kernel";
import {
  Calls,
  Command,
  DataDirectory,
  Extension,
  ExtensionContext,
  ExtensionPoint,
  Registry,
  Secrets,
  Setting,
  Store,
  Stream as SdkStream,
  Theme,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Process from "./process.ts";
import {
  decodeMessage,
  duplex,
  FULL_ACCESS,
  LINE_LIMIT,
  lines,
  ToExtension,
  ToKernel,
} from "./wire.ts";

const MOST_FILES = 4_096;
const MOST_BYTES = 32 * 1024 * 1024;
const MOST_CONTRIBUTIONS = 500;
const MOST_INDEXES = 32;
const MOST_CALLERS = 256;
/** What an extension may have asked and not yet heard back about, its open streams included. */
const MOST_OPEN = 1_000;
/** The most a process may send in one `WINDOW`; what comes sooner waits in its pipe. */
const WINDOW = 100;
const MESSAGES_A_WINDOW = 250;
const BYTES_A_WINDOW = 1024 * 1024;
const LOGS_A_MINUTE = 200;
const UNREAD_BYTES = 32 * 1024 * 1024;
const TEXT_MOST = 4_000;
/** The desktop reads JSON no deeper than 128 levels, the message around a value included. */
const LEVELS_MOST = 100;
const DESCRIPTOR_MOST = 64 * 1024;
const PING_EVERY = "15 seconds";
const PING_LIMIT = "30 seconds";
/** How long an extension may keep the settings waiting for its checks, in all, in one `CHECK_WINDOW`. */
const CHECKS_LIMIT = 3_000;
const CHECK_WINDOW = 60_000;
const CHECKS_KEPT = 4;
/** The most one setting may hold, as the settings file every extension shares would write it. */
const SETTING_MOST = 64 * 1024;
const UNLOAD_LIMIT = "2 seconds";

type Files = ReadonlyMap<string, Buffer>;

const loadError = (reason: string) => new ExtensionLoader.ExtensionLoadError({ reason });

/**
 * The extension's files as they are now, so that a restart and going back to
 * the last good version run what was loaded, whatever the folder holds by then.
 */
const readFiles = (root: string): Files => {
  const files = new Map<string, Buffer>();
  let entries = 0;
  let bytes = 0;
  const walk = (folder: string) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(root, folder), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const relative = NodePath.join(folder, entry.name);
      if (++entries > MOST_FILES) throw loadError(`It has more than ${MOST_FILES} files.`);
      if (entry.isDirectory()) walk(relative);
      else if (entry.isFile()) {
        const contents = NodeFS.readFileSync(NodePath.join(root, relative));
        bytes += contents.length;
        if (bytes > MOST_BYTES) throw loadError("Its files hold more than 32 MB.");
        files.set(relative, contents);
      } else {
        throw loadError(
          `${relative} is a link or a special file. An extension added from Git holds only regular files.`,
        );
      }
    }
  };
  walk("");
  return files;
};

const writeFiles = (files: Files, id: string) => {
  const top = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-isolated-")),
  );
  const root = NodePath.join(top, id);
  NodeFS.mkdirSync(root);
  NodeFS.writeFileSync(NodePath.join(top, "package.json"), '{"type":"module"}\n');
  for (const [relative, contents] of files) {
    const file = NodePath.join(root, relative);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, contents);
  }
  return { top, root };
};

const REFUSED_BY_NODE = /ERR_ACCESS_DENIED|Access to this API has been restricted/;

/** Something the extension's process said, made safe to log and to show. */
const plain = (text: string) => text.slice(0, TEXT_MOST).replaceAll(/[^\P{Cc}\n\t]/gu, " ");

/** Why something failed in the process, naming the extension's files where the user knows them. */
const reasonFrom = (root: string, real: string) => (text: string) => {
  const reason = plain(text.replaceAll(root, real));
  return REFUSED_BY_NODE.test(reason)
    ? `${reason}\nAn extension added from Git reaches no network, other files or programs. ${FULL_ACCESS}`
    : reason;
};

const isTooLarge = (value: unknown) =>
  (JSON.stringify(value) ?? "").length > SETTING_MOST ||
  (JSON.stringify(value, null, 2) ?? "").length > SETTING_MOST;

const isDeeperThan = (levels: number, value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  (levels === 0 || Object.values(value).some((each) => isDeeperThan(levels - 1, each)));

type Descriptor = Readonly<Record<string, unknown>>;
type Decode = (descriptor: unknown) => Effect.Effect<Descriptor, { readonly message: string }>;

/** The points whose contributions are data, or calls the kernel can pass on. */
const CROSSING: Readonly<Record<string, Decode>> = {
  [Command.point.id]: Schema.decodeUnknownEffect(CommandDescriptor),
  [SdkStream.point.id]: Schema.decodeUnknownEffect(StreamDescriptor),
  [Setting.point.id]: Schema.decodeUnknownEffect(SettingDescriptor),
  [Setting.pagePoint.id]: Schema.decodeUnknownEffect(SettingsPageDescriptor),
  [Setting.sectionPoint.id]: Schema.decodeUnknownEffect(SettingsSectionDescriptor),
  [Theme.point.id]: Schema.decodeUnknownEffect(ThemeDescriptor),
};

/** Capabilities that reach the user's programs, other machines or the network. */
const REFUSED_CAPABILITIES = new Set(["settings", "credentials", "devices", "links"]);
/** What only reads yet reaches other machines, refused like the `links` capability. */
const REFUSED_CALLS = new Set([
  "machines.call",
  "machines.watch",
  "machines.nearby",
  "threads.handoffOptions",
  "threads.placeOptions",
]);

class Stopped extends Schema.TaggedError<Stopped>()("Stopped", { reason: Schema.String }) {}

/** An error of the extension's process, with the stack it had there. */
class NotRunning extends Error {
  constructor(text: string) {
    const [message = ""] = text.split("\n    at ", 1);
    const [, name, rest] = /^(\w*Error): ([^]*)$/.exec(message) ?? [];
    super(rest ?? message);
    this.name = name ?? "Error";
    this.stack = text;
  }
}

const encodeCaller = Schema.encodeSync(Caller);
const callerKey = (caller: Caller) => JSON.stringify(encodeCaller(caller));

const readsOnly = (error: Calls.CallsNotAllowed | Calls.CallFailed) =>
  error._tag === "CallFailed" && /^(?:Command|Stream)NotAllowed$/.test(error.error)
    ? new Calls.CallFailed({
        id: error.id,
        error: error.error,
        reason: `${error.reason} An extension added from Git only reads through other extensions. ${FULL_ACCESS}`,
      })
    : error;

interface Isolated {
  readonly files: Files;
  /** The extension's folder, with links resolved. */
  readonly real: string;
  readonly entry: string;
  readonly offered: ReadonlyMap<string, string>;
  readonly stopped: (reason: string) => Effect.Effect<void>;
}

/**
 * Runs the extension in a process of its own for as long as the scope is open.
 * The process reaches the kernel only through `ToKernel`, answered here with
 * the services the kernel made for this extension.
 */
const activate = ({ files, real, entry, offered, stopped }: Isolated) =>
  Effect.gen(function* () {
    const { id, manifest, locales = {} } = yield* ExtensionContext;
    const refusedCapability = manifest.capabilities?.find((each) => REFUSED_CAPABILITIES.has(each));
    if (refusedCapability !== undefined) {
      return yield* Effect.fail(
        new NotRunning(
          `It asks for the ${refusedCapability} capability, which an extension added from Git can’t have. ${FULL_ACCESS}`,
        ),
      );
    }
    const held = Process.hold();
    if (held === undefined) return yield* Effect.fail(new NotRunning(Process.unavailable()));
    const registry = yield* Registry;
    const store = yield* Store.Storage;
    const settings = yield* Setting.Settings;
    const secrets = yield* Secrets.Secrets;
    const calls = yield* Calls.Calls;
    const data = NodeFS.realpathSync((yield* DataDirectory).path);
    const scope = yield* Effect.scope;
    const { top, root } = yield* Effect.acquireRelease(
      Effect.sync(() => writeFiles(files, id)),
      (written) => Effect.sync(() => NodeFS.rmSync(written.top, { recursive: true, force: true })),
    );
    const explain = reasonFrom(root, real);

    // Closed after the process has stopped, so it can still ask while it unloads.
    const io = yield* Scope.fork(scope);
    const died = yield* Deferred.make<never, Stopped>();
    const whileRunning = <A, E>(self: Effect.Effect<A, E>) =>
      Effect.raceFirst(self, Deferred.await(died));
    let started: ReturnType<typeof Process.start> | undefined;
    let broke: string | undefined;
    let running = false;
    let errors = "";

    const end = (reason: string) => {
      broke ??= reason;
      started?.kill();
    };

    /** What the process asked, what it was asked, and which of those sent an item not yet taken. */
    const open = new Set<string | number>();
    const awaited = new Set<string | number>();
    const untaken = new Set<string | number>();
    const { server, client, receive } = yield* duplex((message) => {
      const stdin = started?.child.stdin;
      if (stdin === null || stdin === undefined || !stdin.writable) return;
      if (message._tag === "Exit") open.delete(message.requestId);
      else if (message._tag === "Request") awaited.add(message.id);
      else if (message._tag === "Ack") untaken.delete(message.requestId);
      else if (message._tag === "Interrupt") {
        awaited.delete(message.requestId);
        untaken.delete(message.requestId);
      }
      if (stdin.writableLength > UNREAD_BYTES) return end("It stopped reading what Unblock sent.");
      stdin.write(`${JSON.stringify(message)}\n`);
    });
    const extension = (yield* RpcClient.make(ToExtension, { disableTracing: true }).pipe(
      Effect.provideService(RpcClient.Protocol, client),
      Scope.provide(io),
    )) as RpcClient.FromGroup<typeof ToExtension>;

    let logged = 0;
    let loggedFrom = 0;
    const log = Effect.fnUntraced(function* (
      level: "debug" | "info" | "warn" | "error",
      text: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      if (now - loggedFrom > 60_000) {
        loggedFrom = now;
        logged = 0;
      }
      if (++logged > LOGS_A_MINUTE) return;
      const message = plain(text.replaceAll(root, real)).trim();
      if (message === "") return;
      const write = {
        debug: Effect.logDebug,
        info: Effect.logInfo,
        warn: Effect.logWarning,
        error: Effect.logError,
      }[level];
      yield* write(message).pipe(Effect.annotateLogs({ extension: id }));
    });

    const callers = new Set<string>();
    const remember = (caller: Caller) => {
      const key = callerKey(caller);
      callers.delete(key);
      callers.add(key);
      if (callers.size > MOST_CALLERS) callers.delete(callers.values().next().value ?? "");
    };
    const lost = (what: string, error: Stopped) => `${id} stopped during ${what}. ${error.reason}`;
    const unreadable = "It answered with something Unblock can’t read.";

    const commandOf = (contribution: number, name: string): Command.Implementation => ({
      run: (input, caller) =>
        Effect.suspend(() => {
          remember(caller);
          return whileRunning(extension.run({ contribution, input, caller }));
        }).pipe(
          Effect.catchTags({
            CommandInputInvalid: ({ issue }) =>
              Effect.fail(new CommandInputInvalid({ id: name, issue: plain(issue) })),
            CommandFailed: ({ reason, mayHaveRun }) =>
              Effect.fail(
                new CommandFailed({
                  id: name,
                  reason: explain(reason),
                  ...(mayHaveRun === undefined ? {} : { mayHaveRun }),
                }),
              ),
            Stopped: (error) =>
              Effect.fail(new CommandFailed({ id: name, reason: lost("this command", error) })),
          }),
          Effect.catchDefect(() =>
            Effect.fail(new CommandFailed({ id: name, reason: unreadable })),
          ),
        ),
    });

    const streamOf = (contribution: number, name: string): SdkStream.Implementation => ({
      subscribe: (input, { after, caller }) =>
        Stream.suspend(() => {
          remember(caller);
          return extension.subscribe({ contribution, input, after, caller });
        }).pipe(
          Stream.mapError((error) => {
            switch (error._tag) {
              case "StreamInputInvalid":
                return new StreamInputInvalid({ id: name, issue: plain(error.issue) });
              case "StreamFailed":
                return new StreamFailed({ id: name, reason: explain(error.reason) });
              case "StreamEnded":
                return new StreamEnded({ id: name });
            }
          }),
          Stream.interruptWhen(
            Effect.mapError(Deferred.await(died), () => new StreamEnded({ id: name })),
          ),
          Stream.catchDefect(() => Stream.fail(new StreamFailed({ id: name, reason: unreadable }))),
        ),
    });

    let checkingFrom = 0;
    let checking = 0;
    /**
     * Every read of the settings, any extension's, waits for the checks of each saved value. So
     * what a check gave is kept, and a process that is slow at them is ended.
     */
    const settingOf = (contribution: number, name: string): Setting.Implementation => {
      const checked = new Map<string, unknown>();
      const invalid = (issue: string) => Effect.fail(new SettingInvalid({ id: name, issue }));
      const tooLarge = invalid(`It holds over ${SETTING_MOST / 1024} KB.`);
      return {
        normalize: (value) =>
          Effect.gen(function* () {
            if (isTooLarge(value)) return yield* tooLarge;
            const key = JSON.stringify(value) ?? "";
            if (checked.has(key)) return checked.get(key);
            const began = yield* Clock.currentTimeMillis;
            if (began - checkingFrom > CHECK_WINDOW) {
              checkingFrom = began;
              checking = 0;
            }
            const normalized = yield* whileRunning(
              extension.normalize({ contribution, value }),
            ).pipe(
              Effect.timeoutOrElse({
                duration: Math.max(0, CHECKS_LIMIT - checking),
                orElse: () => {
                  end("It took too long to check its settings.");
                  return Deferred.await(died);
                },
              }),
              Effect.ensuring(
                Effect.map(Clock.currentTimeMillis, (now) => {
                  checking += now - began;
                }),
              ),
            );
            if (isTooLarge(normalized)) return yield* tooLarge;
            if (checked.size >= CHECKS_KEPT) checked.clear();
            checked.set(key, normalized);
            return normalized;
          }).pipe(
            Effect.catchTags({
              SettingInvalid: ({ issue }) => invalid(plain(issue)),
              Stopped: (error) => invalid(lost("this check", error)),
            }),
            Effect.catchDefect(() => invalid(unreadable)),
          ),
      };
    };

    const contributions = new Map<number, Scope.Closeable>();
    const contribute = Effect.fnUntraced(function* (
      contribution: number,
      point: string,
      sent: unknown,
    ) {
      const refused = (reason: string) => new ExtensionPoint.ContributionRefused({ point, reason });
      const decode = Object.hasOwn(CROSSING, point) ? CROSSING[point] : undefined;
      if (decode === undefined) {
        return yield* refused(
          `it takes code that runs inside Unblock, which an extension added from Git can’t give it. ${FULL_ACCESS}`,
        );
      }
      if (contributions.has(contribution) || contributions.size >= MOST_CONTRIBUTIONS) {
        return yield* refused(`an extension adds at most ${MOST_CONTRIBUTIONS} things, each once`);
      }
      if ((JSON.stringify(sent) ?? "").length > DESCRIPTOR_MOST) {
        return yield* refused(`it is described in over ${DESCRIPTOR_MOST / 1024} KB`);
      }
      const descriptor = yield* decode(
        Predicate.isObject(sent) ? { ...sent, extensionId: id } : sent,
      ).pipe(Effect.mapError(({ message }) => refused(plain(message))));
      const name = String(descriptor["id"]);
      if (point === Setting.pagePoint.id) {
        if (name !== id && !name.startsWith(`${id}-`)) {
          return yield* refused(`its id must be "${id}" or start with "${id}-"`);
        }
      } else if (!name.startsWith(`${id}.`)) {
        return yield* refused(`its id must start with "${id}."`);
      }
      const { view, settings: shown } = descriptor;
      const named = [view, ...(Array.isArray(shown) ? shown : [])];
      if (named.some((each) => each !== undefined && !String(each).startsWith(`${id}.`))) {
        return yield* refused("it can only show its own views and settings");
      }
      const existing = yield* registry.descriptors<Descriptor, unknown>({ id: point });
      if (existing.some((each) => each.descriptor["id"] === name)) {
        return yield* refused(`${name} is already registered`);
      }
      const exposed = descriptor["expose"];
      if (
        Array.isArray(exposed) &&
        (exposed.includes("agent") || exposed.includes("link")) &&
        !(Predicate.isObject(descriptor["input"]) && descriptor["input"]["type"] === "object")
      ) {
        return yield* refused("a command exposed to agents or links must take an object as input");
      }
      const implementation =
        point === Command.point.id
          ? commandOf(contribution, name)
          : point === SdkStream.point.id
            ? streamOf(contribution, name)
            : point === Setting.point.id
              ? settingOf(contribution, name)
              : {};
      const mine = yield* Scope.fork(scope);
      contributions.set(contribution, mine);
      yield* registry
        .contribute<Descriptor, unknown>(
          { id: point },
          { extensionId: id, descriptor, implementation },
        )
        .pipe(
          Scope.provide(mine),
          Effect.onError((cause) => {
            contributions.delete(contribution);
            return Scope.close(mine, Exit.failCause(cause));
          }),
        );
    });

    const indexed = new Set<string>();
    const oneRead = yield* Semaphore.make(1);
    /** It reads what the user's own setup shows, and only for a caller the kernel sent it. */
    const callsAs = (
      name: string,
      as: { readonly who: Calls.As["who"]; readonly for?: Caller | undefined },
    ) => {
      const refuse = (error: string, reason: string) =>
        Effect.fail(new Calls.CallFailed({ id: name, error, reason }));
      if (REFUSED_CALLS.has(name)) {
        return refuse(
          "OtherMachineRefused",
          `${id} was added from Git, so it can’t reach other machines. ${FULL_ACCESS}`,
        );
      }
      return as.for === undefined || callers.has(callerKey(as.for))
        ? Effect.succeed<Calls.As>({ ...as, level: "read-only" })
        : refuse("CallerRefused", `${id} named a caller that did not ask it for anything.`);
    };
    const handlers = ToKernel.toLayer({
      contribute: ({ contribution, point, descriptor }) =>
        contribute(contribution, point, descriptor),
      withdraw: ({ contribution }) =>
        Effect.suspend(() => {
          const mine = contributions.get(contribution);
          contributions.delete(contribution);
          return mine === undefined ? Effect.void : Scope.close(mine, Exit.void);
        }),
      "store.declare": ({ collection, indexes }) =>
        Effect.suspend(() => {
          if (new Set([...indexed, ...indexes]).size > MOST_INDEXES) {
            return Effect.fail(
              new Store.StoreError({
                reason: `An extension added from Git indexes at most ${MOST_INDEXES} fields.`,
              }),
            );
          }
          for (const index of indexes) indexed.add(index);
          return store.declare(collection, indexes);
        }),
      "store.get": ({ collection, key }) => store.get(collection, key),
      "store.put": ({ collection, key, version, document }) =>
        store.put(collection, key, version, document),
      "store.delete": ({ collection, key }) => store.delete(collection, key),
      "store.query": ({ collection, where }) => oneRead.withPermit(store.query(collection, where)),
      "store.watch": ({ collection, where, after, changesOnly }) =>
        store.watch(collection, where, after, changesOnly),
      "store.getValue": ({ key }) => store.getValue(key),
      "store.setValue": ({ key, value }) => store.setValue(key, value),
      "store.deleteValue": ({ key }) => store.deleteValue(key),
      "settings.list": () => settings.list,
      "settings.ui": () => settings.ui,
      "settings.inspect": (asked) => settings.inspect(asked.id, asked.layer),
      "settings.set": (asked) => settings.set(asked.id, asked.value, asked.layer),
      "settings.setEntry": (asked) =>
        settings.setEntry(asked.id, asked.layer, asked.key, asked.value),
      "settings.reset": (asked) => settings.reset(asked.id, asked.layer),
      "settings.changes": ({ after }) => settings.changes(after),
      "settings.read": (asked) => settings.read(asked.id),
      "secrets.get": ({ name }) => secrets.get(name),
      "secrets.set": ({ name, value }) => secrets.set(name, value),
      "secrets.remove": ({ name }) => secrets.remove(name),
      "calls.run": ({ command, input, as }) =>
        Effect.flatMap(callsAs(command, as), (caller) => calls.run(command, input, caller)).pipe(
          Effect.mapError(readsOnly),
        ),
      "calls.watch": ({ stream, input, as }) =>
        Stream.unwrap(
          Effect.map(callsAs(stream, as), (caller) => calls.watch(stream, input, caller)),
        ).pipe(Stream.mapError(readsOnly)),
      log: ({ level, message }) => log(level, message),
    });
    yield* RpcServer.make(ToKernel, { disableTracing: true, disableFatalDefects: true }).pipe(
      Effect.provide(handlers),
      Effect.provideService(RpcServer.Protocol, server),
      Effect.forkIn(io),
    );

    const read = (output: Readable) => {
      const cut = lines(LINE_LIMIT);
      let from = 0;
      let messages = 0;
      let bytes = 0;
      return Stream.fromAsyncIterable<Buffer, unknown>(output, (error) => error).pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            const found = cut(chunk);
            if (found === undefined) return end("It sent a line over 4 MB.");
            for (const line of found) {
              if (broke !== undefined) return;
              const message = yield* Effect.option(Effect.try(() => decodeMessage(line)));
              if (message._tag === "None" || isDeeperThan(LEVELS_MOST, message.value)) {
                return end("It sent something Unblock can’t read.");
              }
              if (message.value._tag === "Request") {
                if (open.has(message.value.id) || open.size >= MOST_OPEN) {
                  return end(`It asked for more than ${MOST_OPEN} things at once.`);
                }
                open.add(message.value.id);
              } else if (message.value._tag === "Chunk") {
                if (!awaited.has(message.value.requestId)) continue;
                if (untaken.has(message.value.requestId)) {
                  return end("It sent more of a stream than was asked for.");
                }
                untaken.add(message.value.requestId);
              } else if (message.value._tag === "Exit") {
                awaited.delete(message.value.requestId);
                untaken.delete(message.value.requestId);
              }
              yield* receive(message.value);
            }
            const now = yield* Clock.currentTimeMillis;
            if (now - from >= WINDOW) {
              from = now;
              messages = 0;
              bytes = 0;
            }
            messages += found.length;
            bytes += chunk.length;
            const spent = Math.max(messages / MESSAGES_A_WINDOW, bytes / BYTES_A_WINDOW);
            if (spent > 1) yield* Effect.sleep(WINDOW * spent);
          }),
        ),
        Effect.catchDefect(() => Effect.sync(() => end("It sent something Unblock can’t read."))),
        Effect.ignore,
      );
    };

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const mine = Process.start(held, { files: top, data });
        started = mine;
        const { stdout, stderr } = mine.child;
        if (stdout !== null) yield* Effect.forkIn(read(stdout), io);
        if (stderr !== null) {
          yield* Stream.fromAsyncIterable<Buffer, unknown>(stderr, (error) => error).pipe(
            Stream.runForEach((chunk) => {
              const text = chunk.toString("utf8");
              errors = (errors + text).slice(-TEXT_MOST);
              return log("info", text);
            }),
            Effect.ignore,
            Effect.forkIn(io),
          );
        }
        yield* Effect.promise(() => mine.ended).pipe(
          Effect.flatMap((ended) => {
            const said = errors.trim();
            const reason = explain(
              broke ??
                (/^(?:bwrap|sandbox-exec): /.test(said)
                  ? `Its sandbox could not start: ${said}`
                  : `${ended}${said === "" ? "" : ` ${said}`}`),
            );
            return Effect.andThen(
              Deferred.fail(died, new Stopped({ reason })),
              running ? stopped(reason) : Effect.void,
            );
          }),
          Effect.forkIn(io),
        );
        return mine;
      }),
      ({ kill, ended }) =>
        Effect.gen(function* () {
          running = false;
          yield* whileRunning(extension.unload()).pipe(
            Effect.timeoutOption(UNLOAD_LIMIT),
            Effect.exit,
          );
          kill();
          yield* Effect.promise(() => ended);
        }),
    );

    yield* whileRunning(
      extension.activate({
        id,
        manifest,
        locales,
        root,
        entry,
        data,
        offered: Object.fromEntries(offered),
      }),
    ).pipe(Effect.mapError(({ reason }) => new NotRunning(explain(reason))));
    running = true;
    if (yield* Deferred.isDone(died)) {
      return yield* Effect.mapError(Deferred.await(died), ({ reason }) => new NotRunning(reason));
    }

    yield* extension.ping().pipe(
      Effect.timeout(PING_LIMIT),
      Effect.exit,
      Effect.map((answered) => {
        if (Exit.isFailure(answered)) end("It stopped answering.");
      }),
      Effect.delay(PING_EVERY),
      Effect.forever,
      Effect.forkScoped,
    );
  });

/** An extension that runs `entry` apart from the kernel, from the files `root` holds now. */
export const isolate = ({
  root,
  entry,
  ...rest
}: Pick<Isolated, "offered" | "stopped"> & { readonly root: string; readonly entry: string }) =>
  Effect.try({
    try: () => {
      if (Process.hold() === undefined) throw loadError(Process.unavailable());
      return { files: readFiles(root), real: NodeFS.realpathSync(root) };
    },
    catch: (error) =>
      error instanceof ExtensionLoader.ExtensionLoadError
        ? error
        : loadError(`Could not read its files: ${String(error)}`),
  }).pipe(
    Effect.map((read) =>
      Extension.make({
        activate: activate({ ...read, ...rest, entry: NodePath.relative(root, entry) }),
      }),
    ),
  );
