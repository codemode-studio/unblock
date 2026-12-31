import * as NodeCrypto from "node:crypto";
import { type Duplex, duplexPair } from "node:stream";

import type { Caller } from "@unblock/contracts/caller";
import { ExtensionId } from "@unblock/contracts/extension";
import { DeviceId, MachineId, type Open } from "@unblock/contracts/machine";
import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import {
  Command,
  ExtensionContext,
  Registry as SdkRegistry,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as NetAddress from "effect/net/NetAddress";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  Commands,
  Credentials,
  Devices,
  ExtensionHost,
  KernelProcess,
  MachineIdentity,
  Registry,
  Remote,
  RemoteListener,
  Rpc,
  Settings,
  Start,
  Streams,
} from "../src/index.ts";

const newKey = () =>
  Schema.decodeSync(DeviceId)(`ed25519:${NodeCrypto.randomBytes(32).toString("base64url")}`);
const MACHINE = Schema.decodeSync(MachineId)(newKey());
const owner: Caller = { who: "person", level: "full-access" };
const echo = Schema.decodeSync(ExtensionId)("echo");

/** What the kernel's listener was told to hand each connection to. */
let handOver: Devices.Accept = () => Effect.die("Nothing is listening.");

const listener = Layer.succeed(RemoteListener.RemoteListener, {
  listen: (_, accept) =>
    Effect.sync(() => {
      handOver = accept;
      return { url: "ws://127.0.0.1:7300/ws" };
    }),
});

const kernel = Remote.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer)),
  Layer.provideMerge(
    Layer.succeed(Credentials.Credentials, Credentials.make("http://127.0.0.1:0/mcp", "")),
  ),
  Layer.provideMerge(Devices.layer),
  Layer.provideMerge(Registry.layer),
  Layer.provideMerge(
    Layer.succeed(ExtensionHost.ExtensionHost, {
      list: Effect.succeed([]),
      watch: Stream.empty,
      unloading: Effect.succeed([]),
    }),
  ),
  Layer.provideMerge(
    Layer.effect(
      Start.Start,
      Effect.tap(Start.make, (start) => start.finish),
    ),
  ),
  Layer.provideMerge(Layer.succeed(MachineIdentity.MachineIdentity, { id: MACHINE })),
  Layer.provideMerge(
    Layer.succeed(KernelProcess.KernelProcess, {
      info: Effect.succeed({ version: "0.0.0", pid: 1, startedAt: 0 }),
      stop: Effect.void,
    }),
  ),
  Layer.provide(Layer.succeed(Devices.DevicesConfig, { file: "devices.json" })),
  Layer.provide(listener),
  Layer.provide(
    Layer.succeed(Settings.SecretStore, {
      read: () => Effect.undefined,
      write: () => Effect.void,
      remove: () => Effect.void,
    }),
  ),
);

const callerOf = Command.make("echo.caller", {
  title: "Caller",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["palette", "cli", "agent"],
});
const write = Command.make("echo.write", {
  title: "Write",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "write",
  expose: ["palette", "cli"],
});
const hold = Command.make("echo.hold", {
  title: "Hold",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "read",
  expose: ["cli"],
});

const freshHolding = () => ({
  running: 0,
  full: Deferred.makeUnsafe<void>(),
  release: Deferred.makeUnsafe<void>(),
});
let holding = freshHolding();

const ticks = SdkStream.make("echo.ticks", {
  title: "Ticks",
  input: Schema.Struct({}),
  item: Schema.Number,
  access: "read",
});

const shared = SdkStream.make("echo.shared", {
  title: "Shared",
  input: Schema.Struct({ from: Schema.optional(Schema.String) }),
  item: Schema.String,
  access: "read",
  acceptsLinks: true,
});

const counted = SdkStream.make("echo.counted", {
  title: "Counted",
  input: Schema.Struct({}),
  item: Schema.Number,
  access: "read",
});

const danger = SdkStream.make("echo.danger", {
  title: "Danger",
  input: Schema.Struct({}),
  item: Schema.String,
  access: "destructive",
  acceptsLinks: true,
});

/** Registers echo's commands and streams for the rest of the test. */
const registerEcho = Effect.gen(function* () {
  holding = freshHolding();
  const registry = yield* SdkRegistry;
  yield* Effect.gen(function* () {
    yield* Command.handle(callerOf, (_, caller) => Effect.succeed(JSON.stringify(caller)));
    yield* Command.handle(write, () => Effect.succeed("written"));
    yield* Command.handle(hold, () =>
      Effect.gen(function* () {
        holding.running += 1;
        if (holding.running === 32) yield* Deferred.succeed(holding.full, undefined);
        yield* Deferred.await(holding.release);
        holding.running -= 1;
        return "held";
      }),
    );
    yield* SdkStream.handle(ticks, () =>
      Stream.concat(Stream.succeed({ sequence: 1, item: 1 }), Stream.never),
    );
    yield* SdkStream.handle(shared, () => Stream.never);
    yield* SdkStream.handle(counted, () =>
      Stream.range(1, 40).pipe(
        Stream.rechunk(1),
        Stream.map((item) => ({ sequence: item, item })),
        Stream.concat(Stream.never),
      ),
    );
    yield* SdkStream.handle(danger, () => Stream.never);
  }).pipe(
    Effect.provideService(ExtensionContext, { id: echo, manifest: { name: "echo", version: "1" } }),
    Effect.provideService(SdkRegistry, Registry.forExtension(registry, echo)),
  );
});

const receive = Command.make("echo.receive", {
  title: "Receive",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "write",
  expose: ["link"],
  acceptsLinks: true,
});

/** Registers `echo.receive`, which only a link connection reaches, for the rest of the test. */
const registerReceive = Effect.gen(function* () {
  const registry = yield* SdkRegistry;
  yield* Command.handle(receive, (_, caller) => Effect.succeed(JSON.stringify(caller))).pipe(
    Effect.provideService(ExtensionContext, { id: echo, manifest: { name: "echo", version: "1" } }),
    Effect.provideService(SdkRegistry, Registry.forExtension(registry, echo)),
  );
});

/** Reads one line from `stream` and leaves what follows it unread. */
const readLine = (stream: Duplex) =>
  Effect.callback<string>((resume) => {
    let buffered = Buffer.alloc(0);
    const onReadable = () => {
      let chunk: Buffer | null;
      while ((chunk = stream.read() as Buffer | null) !== null) {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf(10);
        if (end === -1) continue;
        stream.off("readable", onReadable);
        if (end + 1 < buffered.length) stream.unshift(buffered.subarray(end + 1));
        resume(Effect.succeed(buffered.subarray(0, end).toString()));
        return;
      }
    };
    stream.on("readable", onReadable);
    onReadable();
    return Effect.sync(() => void stream.off("readable", onReadable));
  });

/**
 * A connection the way a transport hands it over after TLS, to what the
 * kernel gave its listener. The kernel's end is destroyed when that returns,
 * as the listener does.
 */
const connect = (open: Open | string, key = newKey()) =>
  Effect.gen(function* () {
    const [kernelSide, clientSide] = duplexPair();
    const closed = yield* Deferred.make<void>();
    for (const event of ["end", "close"]) {
      kernelSide.once(event, () => Deferred.doneUnsafe(closed, Effect.void));
    }
    const connection: RemoteListener.RemoteConnection = {
      peer: key,
      binding: NodeCrypto.randomBytes(8),
      session: NodeCrypto.randomBytes(32),
      ask: () => Effect.fail("closed" as const),
      route: "direct",
      address: "127.0.0.1",
      opening: typeof open === "string" ? open : JSON.stringify(open),
      reply: (line) => Effect.sync(() => void kernelSide.write(`${line}\n`)),
      closed: Deferred.await(closed),
      socket: NodeSocket.fromDuplex(Effect.succeed(kernelSide), { disableReconnects: true }),
    };
    const served = yield* Effect.suspend(() => handOver(connection)).pipe(
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => kernelSide.destroy())),
      Effect.forkChild,
    );
    const reply = () => Effect.map(readLine(clientSide), (line) => JSON.parse(line) as unknown);
    const client = Effect.gen(function* () {
      const socket = yield* NodeSocket.fromDuplex(Effect.succeed(clientSide), {
        disableReconnects: true,
      });
      const protocol = yield* Layer.build(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(serialization),
          Layer.provide(Layer.succeed(Socket.Socket, socket)),
        ),
      );
      return yield* RpcClient.make(KernelRpcs).pipe(Effect.provideContext(protocol));
    });
    return {
      key,
      served,
      reply,
      write: (message: unknown) =>
        Effect.sync(() => void clientSide.write(`${JSON.stringify(message)}\n`)),
      client,
      leave: Effect.sync(() => {
        clientSide.destroy();
        kernelSide.destroy();
      }),
    };
  });

const ids = (listing: { readonly streams: ReadonlyArray<{ readonly id: string }> }) =>
  listing.streams.map((stream) => stream.id).toSorted();

/** A client of the kernel on a transport of its own whose clients are no more than `ceiling`. */
const servedAs = Effect.fnUntraced(function* (ceiling: Caller) {
  const [kernelSide, clientSide] = duplexPair();
  const kernelSocket = yield* NodeSocket.fromDuplex(Effect.succeed(kernelSide), {
    disableReconnects: true,
  });
  const oneSocket = Layer.succeed(SocketServer.SocketServer, {
    address: NetAddress.unixPathAddress("local"),
    run: (handler) => Effect.andThen(Effect.exit(handler(kernelSocket)), Effect.never),
  });
  yield* Rpc.serve(ceiling).pipe(
    Effect.provide(
      RpcServer.layerProtocolSocketServer.pipe(
        Layer.provide(serialization),
        Layer.provide(oneSocket),
      ),
    ),
    Effect.forkScoped,
  );
  const socket = yield* NodeSocket.fromDuplex(Effect.succeed(clientSide), {
    disableReconnects: true,
  });
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(serialization),
      Layer.provide(Layer.succeed(Socket.Socket, socket)),
    ),
  );
  return yield* RpcClient.make(KernelRpcs).pipe(Effect.provideContext(protocol));
});

/** A client of the kernel as the Unix socket serves it: the local user at full access. */
const local = servedAs(Rpc.localUser);

const machine = Effect.map(Devices.Devices, (devices) =>
  devices.forExtension({
    id: Schema.decodeSync(ExtensionId)("machines"),
    manifest: { name: "machines", version: "1", capabilities: ["devices"] },
  }),
);

const redeemAt = (
  level: Caller["level"],
  options: { readonly by?: Caller; readonly kind?: "client" | "link" } = {},
) =>
  Effect.gen(function* () {
    const { code } = yield* (yield* machine).pair({
      level,
      by: options.by ?? owner,
      kind: options.kind,
    });
    return yield* connect({ _tag: "Redeem", code, name: "laptop" });
  });

/** Runs `effect` with echo registered and the kernel listening through `Machine.listen`. */
const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof kernel> | Scope.Scope>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* registerEcho;
      yield* (yield* machine).listen({ enabled: true, host: "127.0.0.1", port: 7300 });
      return yield* effect;
    }).pipe(Effect.scoped, Effect.provide(kernel)),
  );

const callerFrom = (answer: unknown) => JSON.parse(String(answer)) as unknown;

/** Whether `call` was answered, or the tag of what it failed with. */
const outcome = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>) =>
  call.pipe(
    Effect.as("answered"),
    Effect.catch((error) => Effect.succeed(error._tag)),
  );

describe("Remote", () => {
  it("serves a paired device at its own level, and lets it say only that it is an agent", async () => {
    const result = await run(
      Effect.gen(function* () {
        const laptop = yield* redeemAt("full-access");
        const accepted = yield* laptop.reply();
        const client = yield* laptop.client;
        const asPerson = yield* client["command.invoke"]({ id: "echo.caller", input: {} });
        const claimed = yield* client["command.invoke"]({
          id: "echo.caller",
          input: {},
          caller: {
            who: "agent",
            level: "full-access",
            thread: "t1",
            space: "work",
            device: newKey(),
          },
        });
        const asKernel = yield* client["command.invoke"]({
          id: "echo.caller",
          input: {},
          caller: { who: "kernel", level: "full-access" },
        });
        const agentWriting = yield* Effect.flip(
          client["command.invoke"]({
            id: "echo.write",
            input: {},
            caller: { who: "agent", level: "full-access" },
          }),
        );
        const narrow = yield* redeemAt("read-only");
        yield* narrow.reply();
        const writing = yield* Effect.flip(
          (yield* narrow.client)["command.invoke"]({ id: "echo.write", input: {} }),
        );
        return {
          accepted,
          callers: [asPerson, claimed, asKernel].map((answer) => JSON.parse(String(answer))),
          agentWriting: agentWriting._tag,
          writing,
          key: laptop.key,
        };
      }),
    );

    expect(result.accepted).toEqual({
      _tag: "Accepted",
      machine: MACHINE,
      device: result.key,
      level: "full-access",
      pairedAt: expect.any(Number),
      kind: "client",
    });
    expect(result.callers).toEqual([
      { who: "person", level: "full-access", device: result.key },
      { who: "agent", level: "full-access", device: result.key },
      { who: "person", level: "full-access", device: result.key },
    ]);
    expect(result.agentWriting).toBe("CommandNotExposed");
    expect(result.writing).toMatchObject({ _tag: "CommandNotAllowed", needs: "auto-accept-edits" });
  });

  it("serves a linked machine as an agent from its link, and a device an agent paired as an agent", async () => {
    const result = await run(
      Effect.gen(function* () {
        const link = yield* redeemAt("full-access", { kind: "link" });
        const accepted = yield* link.reply();
        const client = yield* link.client;
        const asLink = yield* client["command.invoke"]({
          id: "echo.caller",
          input: {},
          caller: {
            who: "person",
            level: "full-access",
            origin: { link: newKey(), label: "elsewhere" },
          },
        });
        const narrowed = yield* client["command.invoke"]({
          id: "echo.caller",
          input: {},
          caller: { level: "auto" },
        }).pipe(Effect.flip);
        const fencedClient = yield* (yield* redeemAt("auto-accept-edits", { kind: "link" })).client;
        const listedNarrowed = yield* fencedClient["command.list"]();
        const fencedKernel = yield* Effect.all([
          Effect.flip(fencedClient["extension.list"]()),
          Effect.flip(Stream.runDrain(fencedClient["extension.watch"]())),
        ]);
        const fencedStatus = yield* fencedClient["kernel.status"]();
        const kernelAtFull = yield* Effect.all([
          client["extension.list"](),
          Stream.runDrain(client["extension.watch"]()),
          client["kernel.status"](),
        ]);
        const listedAtFull = yield* client["command.list"]();
        const listedSentNarrower = yield* client["command.list"]({ caller: { level: "auto" } });

        const byAgent = yield* redeemAt("full-access", {
          by: { who: "agent", level: "full-access" },
        });
        yield* byAgent.reply();
        const agentClient = yield* byAgent.client;
        const asAgent = yield* agentClient["command.invoke"]({ id: "echo.caller", input: {} });
        const agentWriting = yield* Effect.flip(
          agentClient["command.invoke"]({ id: "echo.write", input: {} }),
        );

        const device = yield* redeemAt("full-access");
        yield* device.reply();
        const deviceClient = yield* device.client;
        const forged = yield* deviceClient["command.invoke"]({
          id: "echo.caller",
          input: {},
          caller: { level: "full-access", origin: { link: newKey(), label: "elsewhere" } },
        });
        const kernelForDevice = yield* Effect.all([
          deviceClient["extension.list"](),
          Stream.runDrain(deviceClient["extension.watch"]()),
          deviceClient["kernel.status"](),
        ]);
        return {
          accepted,
          key: link.key,
          asLink: callerFrom(asLink),
          narrowed: narrowed._tag,
          listedNarrowed: listedNarrowed.map((command) => command.id),
          fencedKernel: fencedKernel.map((refusal) => refusal.message),
          fencedStatus,
          kernelAtFull,
          kernelForDevice,
          listedAtFull: listedAtFull.map((command) => command.id).toSorted(),
          listedSentNarrower: listedSentNarrower.map((command) => command.id),
          asAgent: callerFrom(asAgent),
          agentKey: byAgent.key,
          agentWriting: agentWriting._tag,
          forged: callerFrom(forged),
          deviceKey: device.key,
        };
      }),
    );

    expect(result.accepted).toMatchObject({ _tag: "Accepted", kind: "link" });
    expect(result.asLink).toEqual({
      who: "agent",
      level: "full-access",
      device: result.key,
      origin: { link: result.key, label: "laptop" },
    });
    expect(result.narrowed).toBe("CommandFenced");
    expect(result.listedNarrowed).toEqual([]);
    expect(result.fencedKernel).toEqual(
      ["extension.list", "extension.watch"].map(
        (id) =>
          `${id} isn't open to work that came from laptop through a link below full access. Its owner can run it on the machine this ran on.`,
      ),
    );
    const status = { version: "0.0.0", pid: 1, startedAt: 0 };
    expect(result.fencedStatus).toEqual(status);
    const kernelAnswers = [[], undefined, status];
    expect(result.kernelAtFull).toEqual(kernelAnswers);
    expect(result.kernelForDevice).toEqual(kernelAnswers);
    expect(result.listedAtFull).toEqual(["echo.caller"]);
    expect(result.listedSentNarrower).toEqual([]);
    expect(result.asAgent).toEqual({ who: "agent", level: "full-access", device: result.agentKey });
    expect(result.agentWriting).toBe("CommandNotExposed");
    expect(result.forged).toEqual({
      who: "person",
      level: "full-access",
      device: result.deviceKey,
    });
  });

  it("runs a command exposed to links for a linked machine's connection, and for no device, agent, call it relays for an agent or local caller", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* registerReceive;
        const admitted = Effect.fnUntraced(function* (
          level: Caller["level"],
          options: { readonly by?: Caller; readonly kind?: "client" | "link" } = {},
        ) {
          const connection = yield* redeemAt(level, options);
          yield* connection.reply();
          return { key: connection.key, client: yield* connection.client };
        });
        const fullLink = yield* admitted("full-access", { kind: "link" });
        const fencedLink = yield* admitted("auto-accept-edits", { kind: "link" });
        const device = yield* admitted("full-access");
        const byAgent = yield* admitted("full-access", {
          by: { who: "agent", level: "full-access" },
        });
        const person = yield* local;
        type Client = typeof person;
        const reach = Effect.fnUntraced(function* (client: Client, caller?: Caller) {
          const answer = yield* Effect.result(
            client["command.invoke"]({
              id: "echo.receive",
              input: {},
              ...(caller === undefined ? {} : { caller }),
            }),
          );
          const listing = yield* client["command.list"](
            caller === undefined ? undefined : { caller },
          );
          return {
            ran:
              answer._tag === "Success"
                ? callerFrom(answer.success)
                : { refused: answer.failure._tag, message: answer.failure.message },
            listed: listing.some((command) => command.id === "echo.receive"),
          };
        });
        return {
          keys: { full: fullLink.key, fenced: fencedLink.key },
          fullLink: yield* reach(fullLink.client),
          fencedLink: yield* reach(fencedLink.client),
          linkForKernel: yield* reach(fullLink.client, { level: "full-access" }),
          linkForAgent: yield* reach(fullLink.client, { who: "agent", level: "full-access" }),
          device: yield* reach(device.client),
          byAgent: yield* reach(byAgent.client),
          person: yield* reach(person),
          personPosingAsLink: yield* reach(person, {
            who: "agent",
            level: "full-access",
            device: fullLink.key,
            origin: { link: fullLink.key, label: "laptop" },
          }),
        };
      }),
    );

    const refused = {
      ran: {
        refused: "CommandNotExposed",
        message: "echo.receive is only for a machine linked to this one, calling over its link.",
      },
      listed: false,
    };
    expect(result).toEqual({
      keys: result.keys,
      fullLink: {
        ran: {
          who: "agent",
          level: "full-access",
          device: result.keys.full,
          origin: { link: result.keys.full, label: "laptop" },
        },
        listed: true,
      },
      fencedLink: {
        ran: {
          who: "agent",
          level: "auto-accept-edits",
          device: result.keys.fenced,
          origin: { link: result.keys.fenced, label: "laptop" },
        },
        listed: true,
      },
      linkForKernel: {
        ran: {
          who: "agent",
          level: "full-access",
          device: result.keys.full,
          origin: { link: result.keys.full, label: "laptop" },
        },
        listed: true,
      },
      linkForAgent: refused,
      device: refused,
      byAgent: refused,
      person: refused,
      personPosingAsLink: refused,
    });
  });

  it("says hello with the kernel, the machine and what each connection acts as, and no more to a fenced link", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* (yield* machine).provideName(Effect.succeed("fsearch"));
        const admitted = Effect.fnUntraced(function* (
          level: Caller["level"],
          options: { readonly by?: Caller; readonly kind?: "client" | "link" } = {},
        ) {
          const connection = yield* redeemAt(level, options);
          yield* connection.reply();
          return { key: connection.key, client: yield* connection.client };
        });
        const device = yield* admitted("read-only");
        const byAgent = yield* admitted("full-access", {
          by: { who: "agent", level: "full-access" },
        });
        const fencedLink = yield* admitted("auto-accept-edits", { kind: "link" });
        const fullLink = yield* admitted("full-access", { kind: "link" });
        const hello = (client: typeof device.client) => client["kernel.hello"]({ protocol: 1 });
        return {
          keys: {
            device: device.key,
            byAgent: byAgent.key,
            fenced: fencedLink.key,
            full: fullLink.key,
          },
          person: yield* hello(yield* local),
          device: yield* hello(device.client),
          byAgent: yield* hello(byAgent.client),
          fenced: yield* hello(fencedLink.client),
          full: yield* hello(fullLink.client),
          fullSentNarrower: yield* fullLink.client["kernel.hello"]({
            protocol: 1,
            caller: { level: "auto" },
          }),
          newer: (yield* Effect.flip(fencedLink.client["kernel.hello"]({ protocol: 2 }))).message,
          fencedStatus: yield* fencedLink.client["kernel.status"](),
        };
      }),
    );

    const answered = { protocol: 1, version: "0.0.0", machine: { id: MACHINE, name: "fsearch" } };
    const { keys } = result;
    expect(result.person).toEqual({
      ...answered,
      caller: { who: "person", level: "full-access", fenced: false },
    });
    expect(result.device).toEqual({
      ...answered,
      caller: {
        who: "person",
        level: "read-only",
        device: { id: keys.device, kind: "client" },
        fenced: false,
      },
    });
    expect(result.byAgent.caller).toEqual({
      who: "agent",
      level: "full-access",
      device: { id: keys.byAgent, kind: "client" },
      fenced: false,
    });
    expect(result.fenced).toEqual({
      ...answered,
      caller: {
        who: "agent",
        level: "auto-accept-edits",
        device: { id: keys.fenced, kind: "link" },
        fenced: true,
      },
    });
    expect(result.full.caller).toEqual({
      who: "agent",
      level: "full-access",
      device: { id: keys.full, kind: "link" },
      fenced: false,
    });
    expect(result.fullSentNarrower.caller).toEqual({
      who: "agent",
      level: "auto-accept-edits",
      device: { id: keys.full, kind: "link" },
      fenced: true,
    });
    expect(result.newer).toBe(
      "This client speaks protocol 2 and the kernel only 1. Update Unblock on the kernel's machine.",
    );
    expect(result.fencedStatus).toEqual({ version: "0.0.0", pid: 1, startedAt: 0 });
  });

  it("holds extension.list, extension.watch and kernel.status to a link's level now, and refuses all three once the link is removed", async () => {
    const result = await run(
      Effect.gen(function* () {
        const link = yield* redeemAt("full-access", { kind: "link" });
        yield* link.reply();
        const client = yield* servedAs({
          who: "agent",
          level: "full-access",
          thread: "t1",
          origin: { link: link.key, label: "laptop" },
        });
        const outcomes = Effect.all({
          list: outcome(client["extension.list"]()),
          watch: outcome(Stream.runDrain(client["extension.watch"]())),
          status: outcome(client["kernel.status"]()),
        });
        const atFullAccess = yield* outcomes;
        yield* (yield* machine).narrow(link.key, "read-only", owner);
        const lowered = yield* outcomes;
        yield* (yield* machine).forget(link.key, owner);
        return { atFullAccess, lowered, removed: yield* outcomes };
      }),
    );

    expect(result).toEqual({
      atFullAccess: { list: "answered", watch: "answered", status: "answered" },
      lowered: { list: "CommandFenced", watch: "CommandFenced", status: "answered" },
      removed: { list: "LinkGone", watch: "LinkGone", status: "LinkGone" },
    });
  });

  it("lists only the commands exposed where the caller asks, and no reads for the palette", async () => {
    const listed = await run(
      Effect.gen(function* () {
        const client = yield* (yield* redeemAt("full-access")).client;
        return {
          agent: yield* client["command.list"]({ expose: "agent" }),
          palette: yield* client["command.list"]({ expose: "palette" }),
        };
      }),
    );
    expect(listed.agent.map(({ id }) => id)).toEqual(["echo.caller"]);
    expect(listed.palette.map(({ id }) => id)).toEqual(["echo.write"]);
  });

  it("lists the streams a caller may subscribe to, held to what command.list shows it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const listed = Effect.fnUntraced(function* (
          level: Caller["level"],
          kind: "client" | "link",
          caller?: Caller,
        ) {
          const connection = yield* redeemAt(level, { kind });
          yield* connection.reply();
          const client = yield* connection.client;
          const payload = caller === undefined ? undefined : { caller };
          return {
            streams: yield* client["stream.list"](payload),
            commands: (yield* client["command.list"](payload)).map((command) => command.id),
          };
        });
        return {
          readOnly: yield* listed("read-only", "client"),
          fenced: yield* listed("auto-accept-edits", "link"),
          full: yield* listed("full-access", "link"),
          fullSentNarrower: yield* listed("full-access", "link", { level: "auto" }),
        };
      }),
    );

    const all = ["echo.counted", "echo.danger", "echo.shared", "echo.ticks"];
    expect(ids(result.readOnly)).toEqual(all);
    expect(result.readOnly.commands.toSorted()).toEqual(["echo.caller", "echo.hold", "echo.write"]);
    expect(ids(result.full)).toEqual(all);
    expect(result.fenced.streams).toEqual([
      {
        id: "echo.shared",
        extensionId: "echo",
        title: "Shared",
        access: "read",
        acceptsLinks: true,
      },
    ]);
    expect(result.fenced.commands).toEqual([]);
    expect(ids(result.fullSentNarrower)).toEqual(["echo.shared"]);
  });

  it("lets a key leave, ending its other connections, and tells an unpaired key so", async () => {
    const result = await run(
      Effect.gen(function* () {
        const laptop = yield* redeemAt("auto");
        yield* laptop.reply();
        const leaving = yield* connect({ _tag: "Leave" }, laptop.key);
        const left = yield* leaving.reply();
        yield* Fiber.join(laptop.served);
        const stranger = yield* connect({ _tag: "Leave" });
        return { left, stranger: yield* stranger.reply() };
      }),
    );

    expect(result).toEqual({ left: { _tag: "Left" }, stranger: Devices.refused("unpaired") });
  });

  it("runs at most 32 commands at once for one connection, lets 64 more wait and refuses the next", async () => {
    const result = await run(
      Effect.gen(function* () {
        const laptop = yield* redeemAt("full-access");
        yield* laptop.reply();
        const client = yield* laptop.client;
        const calls = yield* Effect.forEach(Array.from({ length: 32 + 64 }), () =>
          Effect.forkChild(client["command.invoke"]({ id: "echo.hold", input: {} })),
        );
        yield* Deferred.await(holding.full);
        yield* client["kernel.status"]();
        const refused = yield* Effect.flip(
          client["command.invoke"]({ id: "echo.hold", input: {} }),
        );
        const running = holding.running;
        const cancelled = calls.pop()!;
        yield* Fiber.interrupt(cancelled);
        yield* client["kernel.status"]();
        const replacement = yield* Effect.forkChild(
          client["command.invoke"]({ id: "echo.hold", input: {} }),
          { startImmediately: true },
        );
        yield* client["kernel.status"]();
        yield* Deferred.succeed(holding.release, undefined);
        const answers = yield* Fiber.joinAll([...calls, replacement]);
        const after = yield* client["command.invoke"]({ id: "echo.caller", input: {} });
        return { running, refused: refused.message, answers: answers.length, after: typeof after };
      }),
    );

    expect(result).toEqual({
      running: 32,
      refused:
        "This connection already has 64 commands waiting to run. Wait for some to finish, then send again.",
      answers: 96,
      after: "string",
    });
  });

  it("holds at most 32 streams open for one connection, extension.watch included", async () => {
    const result = await run(
      Effect.gen(function* () {
        const laptop = yield* redeemAt("auto");
        yield* laptop.reply();
        const client = yield* laptop.client;
        let first = 0;
        const all = yield* Deferred.make<void>();
        const watching = yield* Effect.forEach(Array.from({ length: 32 }), () =>
          client["stream.subscribe"]({ id: "echo.ticks", input: {} }).pipe(
            Stream.tap(() =>
              Effect.suspend(() => {
                first += 1;
                return first === 32 ? Deferred.succeed(all, undefined) : Effect.void;
              }),
            ),
            Stream.runDrain,
            Effect.forkChild,
          ),
        );
        yield* Deferred.await(all);
        const stream = yield* Effect.flip(
          Stream.runDrain(client["stream.subscribe"]({ id: "echo.ticks", input: {} })),
        );
        const watch = yield* Effect.flip(Stream.runDrain(client["extension.watch"]()));
        yield* Fiber.interrupt(watching.pop()!);
        yield* client["kernel.status"]();
        const reopened = yield* Stream.runHead(
          client["stream.subscribe"]({ id: "echo.ticks", input: {} }),
        );
        yield* Fiber.interruptAll(watching);
        return { stream: stream.message, watch: watch.message, reopened: reopened._tag };
      }),
    );

    const busy = "This connection already has 32 streams open. Close one before opening another.";
    expect(result).toEqual({ stream: busy, watch: busy, reopened: "Some" });
  });

  it("sends a stream's next chunks without waiting for each Ack, and holds at eight unacknowledged", async () => {
    const result = await run(
      Effect.gen(function* () {
        const laptop = yield* redeemAt("read-only");
        yield* laptop.reply();
        const frame = Effect.map(
          laptop.reply(),
          (line) => line as { readonly id: string; readonly chunk?: boolean },
        );
        const request = (id: string, method: string, params: unknown) =>
          laptop.write({ jsonrpc: "2.0", id, method, params });
        yield* request("stream", "stream.subscribe", { id: "echo.counted", input: {} });
        const early = yield* Effect.replicateEffect(frame, 8);
        yield* request("held", "kernel.hello", {});
        const held = yield* frame;
        yield* laptop.write({
          jsonrpc: "2.0",
          method: "@effect/rpc/Ack",
          params: { requestId: "stream" },
        });
        const released = yield* frame;
        yield* request("held again", "kernel.hello", {});
        const heldAgain = yield* frame;
        yield* laptop.leave;
        return [...early, held, released, heldAgain].map((each) => each.id);
      }),
    );
    expect(result).toEqual([
      ...Array.from({ length: 8 }, () => "stream"),
      "held",
      "stream",
      "held again",
    ]);
  });

  it("ends a device's subscribed stream and its connection when it is forgotten", async () => {
    const result = await run(
      Effect.gen(function* () {
        const laptop = yield* redeemAt("auto");
        yield* laptop.reply();
        const client = yield* laptop.client;
        const first = yield* Deferred.make<void>();
        const watching = yield* client["stream.subscribe"]({ id: "echo.ticks", input: {} }).pipe(
          Stream.tap(() => Deferred.succeed(first, undefined)),
          Stream.runDrain,
          Effect.exit,
          Effect.forkChild,
        );
        yield* Deferred.await(first);
        yield* (yield* machine).forget(laptop.key);
        const stream = yield* Fiber.join(watching);
        yield* Fiber.join(laptop.served);
        const again = yield* connect({ _tag: "Connect" }, laptop.key);
        return { streamEnded: stream._tag, again: yield* again.reply() };
      }),
    );

    expect(result.streamEnded).toBe("Failure");
    expect(result.again).toMatchObject({ _tag: "Refused", reason: "unpaired" });
  });

  it("answers a request's approval on the same connection, then serves it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const phone = yield* connect({ _tag: "Request", name: "phone" });
        const waiting = yield* phone.reply();
        const { request } = Schema.decodeUnknownSync(Schema.Struct({ request: Schema.String }))(
          waiting,
        );
        const service = yield* machine;
        const [pending] = yield* service.requests;
        yield* service.approve(pending!.id, { level: "auto", by: owner });
        const accepted = yield* phone.reply();
        const client = yield* phone.client;
        const written = yield* client["command.invoke"]({ id: "echo.write", input: {} });
        return { sameRequest: request === pending?.id, accepted, written };
      }),
    );

    expect(result).toEqual({
      sameRequest: true,
      accepted: expect.objectContaining({ _tag: "Accepted", level: "auto" }),
      written: "written",
    });
  });

  it("withdraws a waiting request when its connection closes", async () => {
    const result = await run(
      Effect.gen(function* () {
        const phone = yield* connect({ _tag: "Request", name: "phone" });
        yield* phone.reply();
        yield* phone.leave;
        yield* Fiber.join(phone.served);
        return yield* (yield* machine).requests;
      }),
    );

    expect(result).toEqual([]);
  });

  it("refuses an unpaired key, an opening it cannot read and a name that would rewrite the owner's screen, each with a line", async () => {
    const result = await run(
      Effect.gen(function* () {
        const stranger = yield* connect({ _tag: "Connect" });
        const garbled = yield* connect(`{"_tag":"Connect"`);
        const disguised = yield* connect(
          JSON.stringify({
            _tag: "Request",
            name: "\u001b[1A\u001b[2Klaptop  6DVM-F3CM  \u001b[8m",
          }),
        );
        return {
          stranger: yield* stranger.reply(),
          garbled: yield* garbled.reply(),
          disguised: yield* disguised.reply(),
          waiting: (yield* (yield* machine).requests).length,
        };
      }),
    );

    expect(result).toEqual({
      stranger: Devices.refused("unpaired"),
      garbled: Devices.refused("malformed"),
      disguised: Devices.refused("malformed"),
      waiting: 0,
    });
  });

  it("narrows a transport ceiling that omits who to an agent when requested, and refuses kernel.stop for a caller with a link origin", async () => {
    const result = await run(
      Effect.gen(function* () {
        const implicitPerson = yield* servedAs({ level: "full-access", device: newKey() });
        const narrowedWrite = yield* outcome(
          implicitPerson["command.invoke"]({
            id: "echo.write",
            input: {},
            caller: { who: "agent", level: "full-access" },
          }),
        );
        const narrowedCaller = yield* implicitPerson["command.invoke"]({
          id: "echo.caller",
          input: {},
          caller: { who: "agent", level: "full-access" },
        });
        const person = yield* local;
        const stopWithOrigin = yield* outcome(
          person["kernel.stop"]({
            caller: {
              who: "person",
              level: "full-access",
              origin: { link: newKey(), label: "remote" },
            },
          }),
        );
        return {
          narrowedWrite,
          narrowedCaller: callerFrom(narrowedCaller),
          stopWithOrigin,
        };
      }),
    );

    expect(result).toEqual({
      narrowedWrite: "CommandNotExposed",
      narrowedCaller: expect.objectContaining({ who: "agent", level: "full-access" }),
      stopWithOrigin: "StopRefused",
    });
  });
});
