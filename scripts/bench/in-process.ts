import * as fs from "node:fs";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { MachineId } from "../../packages/contracts/src/machine.ts";
import {
  Commands,
  Credentials,
  Devices,
  ExtensionHost,
  ExtensionLoader,
  Links,
  MachineIdentity,
  Registry,
  RemoteDialer,
  RemoteListener,
  Settings,
  Store,
  Streams,
} from "../../packages/kernel/src/index.ts";
import {
  Collection,
  Command,
  Extension,
  Store as SdkStore,
  Stream as SdkStream,
} from "../../packages/sdk/src/index.ts";
import { percentile, median } from "./report.ts";
import type { IN_PROCESS_SCENARIOS, Measured, Sizes } from "./scenarios.ts";

const FULL = { level: "full-access" } as const;

const Ping = Schema.Struct({ n: Schema.Number });
const Note = Schema.Struct({ id: Schema.String, body: Schema.String, n: Schema.Number });

interface Captured {
  pubsub: PubSub.PubSub<number> | undefined;
  subscribed: number;
  allSubscribed: Deferred.Deferred<void> | undefined;
  subscribers: number;
  notes:
    | {
        readonly put: (note: typeof Note.Type) => Effect.Effect<void, SdkStore.StoreError>;
        readonly get: (
          id: string,
        ) => Effect.Effect<Option.Option<typeof Note.Type>, SdkStore.StoreError>;
      }
    | undefined;
}

const captured: Captured = {
  pubsub: undefined,
  subscribed: 0,
  allSubscribed: undefined,
  subscribers: 0,
  notes: undefined,
};

const benchExtension = () =>
  Extension.make({
    activate: Effect.gen(function* () {
      yield* Command.handle(
        Command.make("bench.ping", {
          title: "Ping",
          input: Ping,
          output: Ping,
          access: "read",
          expose: ["cli"],
        }),
        (input) => Effect.succeed(input),
      );
      const pubsub = yield* PubSub.unbounded<number>();
      captured.pubsub = pubsub;
      yield* SdkStream.handle(
        SdkStream.make("bench.feed", {
          title: "Feed",
          input: Schema.Struct({}),
          item: Ping,
          access: "read",
        }),
        () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(pubsub);
              captured.subscribed += 1;
              if (
                captured.allSubscribed !== undefined &&
                captured.subscribed === captured.subscribers
              ) {
                yield* Deferred.succeed(captured.allSubscribed, undefined);
              }
              return Stream.fromSubscription(subscription).pipe(
                Stream.map((n) => ({ sequence: n, item: { n } })),
              );
            }),
          ),
      );
      const notes = yield* SdkStore.collection(
        Collection.make("notes", { schema: Note, key: "id" }),
      );
      captured.notes = notes;
    }),
  });

const loadExtension = (id: string, commands: number) =>
  Extension.make({
    activate: Effect.forEach(
      Array.from({ length: commands }, (_, index) => index),
      (index) =>
        Command.handle(
          Command.make(`${id}.c${index}`, {
            title: `Command ${index}`,
            input: Ping,
            output: Ping,
            access: "read",
            expose: ["cli"],
          }),
          (input) => Effect.succeed(input),
        ),
      { discard: true },
    ),
  });

const loader = (commandsEach: number) =>
  Layer.succeed(ExtensionLoader.ExtensionLoader, {
    isolation: Effect.succeed(undefined),
    load: ({ root }) => {
      const id = path.basename(root);
      return Effect.succeed(id === "bench" ? benchExtension() : loadExtension(id, commandsEach));
    },
  });

const writeManifest = (directory: string, id: string) => {
  fs.mkdirSync(path.join(directory, id), { recursive: true });
  fs.writeFileSync(
    path.join(directory, id, "extension.json"),
    JSON.stringify({ name: id, version: "1.0.0" }),
  );
};

const noSecrets = Layer.succeed(Settings.SecretStore, {
  read: () => Effect.undefined,
  write: () => Effect.void,
  remove: () => Effect.void,
});
const identity = Layer.succeed(MachineIdentity.MachineIdentity, {
  id: Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(43)}`),
});

const kernel = (home: string, commandsEach: number) =>
  ExtensionHost.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        Store.layer,
        Settings.layer.pipe(
          Layer.provide(
            Layer.succeed(Settings.SettingsConfig, {
              layers: [{ layer: "user", file: path.join(home, "settings.json"), secrets: home }],
            }),
          ),
          Layer.provide(noSecrets),
        ),
        Layer.succeed(Credentials.Credentials, Credentials.make("http://127.0.0.1:0/mcp", "")),
        Devices.layer.pipe(
          Layer.provide(identity),
          Layer.provide(
            Layer.succeed(Devices.DevicesConfig, { file: path.join(home, "devices.json") }),
          ),
          Layer.provide(
            Layer.succeed(RemoteListener.RemoteListener, {
              listen: () => Effect.die("The bench does not listen."),
            }),
          ),
          Layer.provide(noSecrets),
        ),
        Links.layer.pipe(
          Layer.provide(identity),
          Layer.provide(Layer.succeed(Links.LinksConfig, { file: path.join(home, "links.json") })),
          Layer.provide(
            Layer.succeed(RemoteDialer.RemoteDialer, {
              dial: () => Effect.die("The bench does not dial."),
              leave: () => Effect.succeed("unreachable"),
            }),
          ),
          Layer.provide(noSecrets),
        ),
      ),
    ),
    Layer.provide(SqliteClient.layer({ filename: path.join(home, "data.db") })),
    Layer.provideMerge(Registry.layer),
    Layer.provide(
      Layer.succeed(ExtensionHost.ExtensionHostConfig, {
        sources: [
          { source: "builtin", directory: path.join(home, "builtin") },
          { source: "space", directory: path.join(home, "space") },
        ],
        typechecker: { command: "tsc", args: [] },
        dataDirectory: path.join(home, "data"),
        home,
      }),
    ),
    Layer.provide(loader(commandsEach)),
    Layer.provide(NodeServices.layer),
  );

const freshHome = (work: string, name: string) => {
  const home = path.join(work, name);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(path.join(home, "builtin"), { recursive: true });
  fs.mkdirSync(path.join(home, "space"), { recursive: true });
  return home;
};

const activeCount = (ids: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const host = yield* ExtensionHost.ExtensionHost;
    yield* host.watch.pipe(
      Stream.scan(
        (): ReadonlySet<string> => new Set(),
        (active, event) => {
          if (event._tag === "Snapshot") {
            return new Set(
              event.extensions.filter((each) => each.state === "active").map((each) => each.id),
            );
          }
          const next = new Set(active);
          if (event._tag === "Removed") next.delete(event.id);
          else if (event.status.state === "active") next.add(event.status.id);
          else next.delete(event.status.id);
          return next;
        },
      ),
      Stream.filter((active) => [...ids].every((id) => active.has(id))),
      Stream.runHead,
    );
  });

const elapsed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = performance.now();
    yield* effect;
    return performance.now() - started;
  });

const toUs = (ms: number) => ms * 1_000;

const onBenchKernel = <A, E>(
  work: string,
  effect: Effect.Effect<
    A,
    E,
    Commands.Commands | Streams.Streams | ExtensionHost.ExtensionHost | Scope.Scope
  >,
) => {
  const home = freshHome(work, "kernel");
  writeManifest(path.join(home, "space"), "bench");
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* activeCount(new Set(["bench"]));
      return yield* effect;
    }).pipe(Effect.provide(kernel(home, 0)), Effect.scoped),
  );
};

const ping = (n: number) =>
  Effect.flatMap(Commands.Commands, (commands) => commands.invoke("bench.ping", { n }, FULL));

const dispatch = (sizes: Sizes, work: string): Promise<Measured> =>
  onBenchKernel(
    work,
    Effect.gen(function* () {
      for (let n = 0; n < sizes.dispatchWarmup; n++) yield* ping(n);
      const each: number[] = [];
      for (let n = 0; n < sizes.dispatchCalls; n++) each.push(toUs(yield* elapsed(ping(n))));
      const batches: number[] = [];
      for (let batch = 0; batch < sizes.dispatchBatches; batch++) {
        const took = yield* elapsed(
          Effect.forEach(
            Array.from({ length: sizes.dispatchInFlight }, (_, n) => n),
            ping,
            { concurrency: "unbounded", discard: true },
          ),
        );
        batches.push(toUs(took) / sizes.dispatchInFlight);
      }
      return {
        "dispatch.callUs.median": median(each),
        "dispatch.callUs.p99": percentile(each, 99),
        "dispatch.inFlightUs": median(batches),
      };
    }),
  );

const stream = (sizes: Sizes, work: string): Promise<Measured> =>
  onBenchKernel(
    work,
    Effect.gen(function* () {
      const streams = yield* Streams.Streams;
      const ready = yield* Deferred.make<void>();
      captured.subscribed = 0;
      captured.subscribers = sizes.streamSubscribers;
      captured.allSubscribed = ready;
      const fibers = yield* Effect.forEach(Array.from({ length: sizes.streamSubscribers }), () =>
        streams
          .subscribe({ id: "bench.feed", input: {} }, FULL)
          .pipe(Stream.take(sizes.streamItems), Stream.runDrain, Effect.forkScoped),
      );
      yield* Deferred.await(ready);
      const pubsub = captured.pubsub;
      if (pubsub === undefined) return yield* Effect.die("The bench extension has no feed.");
      const took = yield* elapsed(
        Effect.gen(function* () {
          for (let n = 1; n <= sizes.streamItems; n++) yield* PubSub.publish(pubsub, n);
          yield* Fiber.joinAll(fibers);
        }),
      );
      return { "stream.itemUs": toUs(took) / sizes.streamItems };
    }),
  );

const store = (sizes: Sizes, work: string): Promise<Measured> =>
  onBenchKernel(
    work,
    Effect.gen(function* () {
      const notes = captured.notes;
      if (notes === undefined) return yield* Effect.die("The bench extension has no store.");
      const body = "x".repeat(200);
      const puts: number[] = [];
      for (let n = 0; n < sizes.storeOperations; n++) {
        puts.push(toUs(yield* elapsed(notes.put({ id: `note-${n}`, body, n }))));
      }
      const gets: number[] = [];
      for (let n = 0; n < sizes.storeOperations; n++) {
        gets.push(toUs(yield* elapsed(notes.get(`note-${n}`))));
      }
      return {
        "store.putUs.median": median(puts),
        "store.putUs.p99": percentile(puts, 99),
        "store.getUs.median": median(gets),
        "store.getUs.p99": percentile(gets, 99),
      };
    }),
  );

const extensions = async (sizes: Sizes, work: string): Promise<Measured> => {
  const home = freshHome(work, "extensions");
  const ids = Array.from({ length: sizes.extensions }, (_, n) => `load${n}`);
  for (const id of ids) writeManifest(path.join(home, "space"), id);
  return Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const started = performance.now();
      const context = yield* Layer.buildWithScope(kernel(home, sizes.commandsPerExtension), scope);
      yield* activeCount(new Set(ids)).pipe(Effect.provide(context));
      const loaded = performance.now() - started;
      const commands = yield* Effect.provide(
        Effect.flatMap(Commands.Commands, (each) => each.list),
        context,
      );
      if (commands.length < sizes.extensions * sizes.commandsPerExtension) {
        return yield* Effect.die(`Only ${commands.length} commands registered.`);
      }
      const unloaded = yield* elapsed(Scope.close(scope, Exit.void));
      return { "extensions.loadMs": loaded, "extensions.unloadMs": unloaded };
    }),
  );
};

export const IN_PROCESS: Record<
  (typeof IN_PROCESS_SCENARIOS)[number],
  (sizes: Sizes, work: string) => Promise<Measured>
> = {
  dispatch,
  stream,
  extensions,
  store,
};
