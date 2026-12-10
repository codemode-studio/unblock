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
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  Commands,
  Devices,
  ExtensionHost,
  KernelProcess,
  MachineIdentity,
  Registry,
  Remote,
  RemoteListener,
  Settings,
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
  Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer, Devices.layer)),
  Layer.provideMerge(Registry.layer),
  Layer.provideMerge(
    Layer.succeed(ExtensionHost.ExtensionHost, {
      list: Effect.succeed([]),
      watch: Stream.empty,
    }),
  ),
  Layer.provideMerge(Layer.succeed(MachineIdentity.MachineIdentity, { id: MACHINE })),
  Layer.provide(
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
  expose: ["cli", "agent"],
});
const write = Command.make("echo.write", {
  title: "Write",
  input: Schema.Struct({}),
  output: Schema.String,
  access: "write",
  expose: ["cli"],
});
const ticks = SdkStream.make("echo.ticks", {
  title: "Ticks",
  input: Schema.Struct({}),
  item: Schema.Number,
  access: "read",
});

/** Registers echo's commands and stream for the rest of the test. */
const registerEcho = Effect.gen(function* () {
  const registry = yield* SdkRegistry;
  yield* Effect.gen(function* () {
    yield* Command.handle(callerOf, (_, caller) => Effect.succeed(JSON.stringify(caller)));
    yield* Command.handle(write, () => Effect.succeed("written"));
    yield* SdkStream.handle(ticks, () =>
      Stream.concat(Stream.succeed({ sequence: 1, item: 1 }), Stream.never),
    );
  }).pipe(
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
      client,
      leave: Effect.sync(() => {
        clientSide.destroy();
        kernelSide.destroy();
      }),
    };
  });

const machine = Effect.map(Devices.Devices, (devices) =>
  devices.forExtension({
    id: Schema.decodeSync(ExtensionId)("machines"),
    manifest: { name: "machines", version: "1", capabilities: ["devices"] },
  }),
);

const redeemAt = (level: Caller["level"]) =>
  Effect.gen(function* () {
    const { code } = yield* (yield* machine).pair({ level, by: owner });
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
    });
    expect(result.callers).toEqual([
      { who: "person", level: "full-access", device: result.key },
      { who: "agent", level: "full-access", device: result.key },
      { who: "person", level: "full-access", device: result.key },
    ]);
    expect(result.agentWriting).toBe("CommandNotExposed");
    expect(result.writing).toMatchObject({ _tag: "CommandNotAllowed", needs: "auto-accept-edits" });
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
});
