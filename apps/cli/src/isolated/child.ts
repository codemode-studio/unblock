import * as NodeModule from "node:module";
import NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import NodeV8 from "node:v8";
import { Console } from "node:console";

import {
  Calls,
  Command,
  Credentials,
  DataDirectory,
  Extension,
  ExtensionContext,
  ExtensionPoint,
  Extensions,
  KernelHome,
  Machine,
  Registry,
  Secrets,
  Setting,
  Store,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { addRoot, installHooks } from "../extension-modules.ts";
import {
  decodeMessage,
  duplex,
  FULL_ACCESS,
  lines,
  NotActivated,
  ToExtension,
  ToKernel,
} from "./wire.ts";

const refuse = (what: string) => (): never => {
  throw new Error(`An extension added from Git can’t ${what}. ${FULL_ACCESS}`);
};

const writeOut = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
globalThis.console = new Console(process.stderr);
globalThis.fetch = async () => refuse("use the network")();

// Node's permission model does not cover signals, priorities or V8's flags.
for (const name of ["kill", "_kill", "_debugProcess", "_debugEnd"]) {
  Object.defineProperty(process, name, { value: refuse("signal other programs") });
}
Object.defineProperty(NodeOS, "setPriority", { value: refuse("change other programs") });
Object.defineProperty(NodeV8, "setFlagsFromString", { value: refuse("change how Node runs") });
NodeModule.syncBuiltinESMExports();

/** A service this process does not have: reaching for any part of it says so. */
const without = (what: string): never => new Proxy({}, { get: refuse(what) }) as never;

const spawner = ChildProcessSpawner.make(() =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "ChildProcess",
      method: "spawn",
      description: `An extension added from Git can’t start programs. ${FULL_ACCESS}`,
    }),
  ),
);

type Kernel = RpcClient.FromGroup<typeof ToKernel>;

const storage = (kernel: Kernel): Store.Storage["Service"] => ({
  declare: (collection, indexes) => kernel["store.declare"]({ collection, indexes }),
  get: (collection, key) => kernel["store.get"]({ collection, key }),
  put: (collection, key, version, document) =>
    kernel["store.put"]({ collection, key, version, document }),
  delete: (collection, key) => kernel["store.delete"]({ collection, key }),
  query: (collection, where) => kernel["store.query"]({ collection, where }),
  watch: (collection, where, after, changesOnly) =>
    kernel["store.watch"]({ collection, where, after, changesOnly }),
  getValue: (key) => kernel["store.getValue"]({ key }),
  setValue: (key, value) => kernel["store.setValue"]({ key, value }),
  deleteValue: (key) => kernel["store.deleteValue"]({ key }),
});

const settings = (kernel: Kernel): Setting.Settings["Service"] =>
  ({
    list: kernel["settings.list"](),
    ui: kernel["settings.ui"](),
    inspect: (id, layer) => kernel["settings.inspect"]({ id, layer }),
    set: (id, value, layer) => kernel["settings.set"]({ id, value, layer }),
    setEntry: (id, layer, key, value) => kernel["settings.setEntry"]({ id, layer, key, value }),
    reset: (id, layer) => kernel["settings.reset"]({ id, layer }),
    changes: (after) => kernel["settings.changes"]({ after }),
    read: (id) => kernel["settings.read"]({ id }),
  }) as Setting.Settings["Service"];

const secrets = (kernel: Kernel): Secrets.Secrets["Service"] => ({
  get: (name) => kernel["secrets.get"]({ name }),
  set: (name, value) => kernel["secrets.set"]({ name, value }),
  remove: (name) => kernel["secrets.remove"]({ name }),
});

const calls = (kernel: Kernel): Calls.Calls["Service"] => ({
  run: (command, input, { who, for: caller }) =>
    kernel["calls.run"]({ command, input, as: { who, for: caller } }),
  watch: (stream, input, { who, for: caller }) =>
    kernel["calls.watch"]({ stream, input, as: { who, for: caller } }),
});

/** What the extension contributed, by the number the kernel calls it by. */
const implementations = new Map<number, unknown>();
const implementation = <Descriptor, Implementation>(
  contribution: number,
  _point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
) => implementations.get(contribution) as Implementation;

/** The registry as an isolated extension sees it: it holds only what the extension contributed. */
const makeRegistry = Effect.fnUntraced(function* (kernel: Kernel, id: string) {
  type Contributed = {
    readonly point: string;
    readonly contribution: ExtensionPoint.Contribution<unknown, unknown>;
  };
  let count = 0;
  const own = yield* SubscriptionRef.make<ReadonlyArray<Contributed>>([]);
  const at =
    <Descriptor, Implementation>(
      point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
    ) =>
    (all: ReadonlyArray<Contributed>) =>
      all.flatMap((each) => (each.point === point.id ? [each.contribution] : [])) as Array<
        ExtensionPoint.Contribution<Descriptor, Implementation>
      >;
  return Registry.of({
    contribute: (point, contribution) =>
      Effect.gen(function* () {
        const number = ++count;
        const added: Contributed = { point: point.id, contribution };
        if (contribution.offered === true || !point.id.startsWith(`${id}/`)) {
          implementations.set(number, contribution.implementation);
          yield* Effect.acquireRelease(
            kernel.contribute({
              contribution: number,
              point: point.id,
              descriptor: contribution.descriptor,
            }),
            () =>
              Effect.andThen(
                kernel.withdraw({ contribution: number }),
                Effect.sync(() => implementations.delete(number)),
              ),
          );
        }
        yield* Effect.acquireRelease(
          SubscriptionRef.update(own, (all) => [...all, added]),
          () => SubscriptionRef.update(own, (all) => all.filter((each) => each !== added)),
        );
      }),
    descriptors: (point) => Effect.map(SubscriptionRef.get(own), at(point)),
    contributions: (point) => Effect.map(SubscriptionRef.get(own), at(point)),
    watch: (point) => Stream.map(SubscriptionRef.changes(own), at(point)),
  });
});

const LEVELS = { Debug: "debug", Warn: "warn", Error: "error", Fatal: "error" } as const;
const logger = (kernel: Kernel) =>
  Logger.make(({ logLevel, message, cause }) => {
    const parts = Array.isArray(message) ? message : [message];
    const text = parts.map((part) => (typeof part === "string" ? part : NodeUtil.inspect(part)));
    if (cause.reasons.length > 0) text.push(Cause.pretty(cause));
    const level = logLevel in LEVELS ? LEVELS[logLevel as keyof typeof LEVELS] : "info";
    Effect.runFork(kernel.log({ level, message: text.join(" ") }));
  });

const load = (root: string, entry: string, offered: Readonly<Record<string, string>>) =>
  Effect.tryPromise({
    try: async () => {
      installHooks(new Map(Object.entries(offered)));
      addRoot(root);
      const file = NodePath.join(root, entry);
      const module = (await import(NodeURL.pathToFileURL(file).href)) as {
        readonly default?: unknown;
      };
      if (Extension.isExtension(module.default)) return module.default;
      throw new Error(`${entry} must default-export Extension.make(...).`);
    },
    catch: (error) => error,
  });

const main = Effect.gen(function* () {
  const { server, client, receive } = yield* duplex((message) => {
    writeOut(`${JSON.stringify(message)}\n`);
  });
  const kernel = (yield* RpcClient.make(ToKernel, { disableTracing: true }).pipe(
    Effect.provideService(RpcClient.Protocol, client),
  )) as Kernel;
  const scope = yield* Scope.make();

  const handlers = ToExtension.toLayer({
    activate: ({ id, manifest, locales, root, entry, data, offered }) =>
      Effect.gen(function* () {
        const extension = yield* load(root, entry, offered);
        const registry = yield* makeRegistry(kernel, id);
        yield* extension.activate.pipe(
          Effect.provideService(ExtensionContext, { id, manifest, locales }),
          Effect.provideService(Registry, registry),
          Effect.provideService(Store.Storage, storage(kernel)),
          Effect.provideService(Setting.Settings, settings(kernel)),
          Effect.provideService(Secrets.Secrets, secrets(kernel)),
          Effect.provideService(Calls.Calls, calls(kernel)),
          Effect.provideService(DataDirectory, { path: data }),
          Effect.provideService(KernelHome, without("see where Unblock keeps its files")),
          Effect.provideService(Credentials.Credentials, without("issue sign-ins")),
          Effect.provideService(Machine.Machine, without("manage devices")),
          Effect.provideService(Machine.Links, without("reach other machines")),
          Effect.provideService(Extensions.Extensions, without("manage extensions")),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(
            Layer.mergeAll(
              NodeFileSystem.layer,
              NodePathLayer.layer,
              Logger.layer([logger(kernel)]),
            ),
          ),
        );
      }).pipe(
        Scope.provide(scope),
        Effect.catchCause((cause) =>
          Effect.fail(new NotActivated({ reason: Cause.pretty(cause) })),
        ),
      ),
    run: ({ contribution, input, caller }) =>
      Effect.suspend(() => implementation(contribution, Command.point).run(input, caller)),
    subscribe: ({ contribution, input, after, caller }) =>
      Stream.suspend(() =>
        implementation(contribution, SdkStream.point).subscribe(input, { after, caller }),
      ),
    normalize: ({ contribution, value }) =>
      Effect.suspend(() => implementation(contribution, Setting.point).normalize(value)),
    ping: () => Effect.void,
    unload: () => Scope.close(scope, Exit.void),
  });
  yield* RpcServer.make(ToExtension, { disableTracing: true, disableFatalDefects: true }).pipe(
    Effect.provide(handlers),
    Effect.provideService(RpcServer.Protocol, server),
    Effect.forkScoped,
  );

  const cut = lines(Infinity);
  process.stdin.on("data", (chunk: Buffer) => {
    for (const line of cut(chunk) ?? process.exit(1)) Effect.runFork(receive(decodeMessage(line)));
  });
  process.stdin.on("end", () => process.exit(0));
  yield* Effect.never;
});

Effect.runFork(Effect.scoped(main));
