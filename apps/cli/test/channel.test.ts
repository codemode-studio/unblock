import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { duplexPair } from "node:stream";
import * as NodeTLS from "node:tls";
import * as NodeURL from "node:url";

import { ExtensionId } from "@unblock/contracts/extension";
import { CHANNEL_SUBPROTOCOL, MachineId, Open, Reply } from "@unblock/contracts/machine";
import { KernelRpcs, serialization } from "@unblock/contracts/rpc";
import * as Kernel from "@unblock/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { type ClientOptions, WebSocket, WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { certificate } from "../src/channel/certificate.ts";
import * as Tls from "../src/channel/tls.ts";
import * as FileSecretStore from "../src/file-secret-store.ts";
import * as Identity from "../src/identity.ts";
import * as NodeRemoteDialer from "../src/node-remote-dialer.ts";
import * as NodeRemoteListener from "../src/node-remote-listener.ts";
import * as Remote from "../src/remote.ts";
import { dial } from "./channel-client.ts";
import { foreignIdentity } from "./foreign-certificate.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

let home: string;
const keyAt = (name: string) =>
  Effect.runSync(Identity.load(NodePath.join(home, "identity", name)));

beforeEach(() => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "channel-"));
});

afterEach(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});

/** A kernel's end and a client's end of one TLS session over an in-memory pipe. */
const handshake = (server: NodeTLS.SecureContext, client: NodeTLS.SecureContext) => {
  const [kernelSide, clientSide] = duplexPair();
  return {
    kernel: Tls.serverSocket(kernelSide, server),
    client: Tls.clientSocket(clientSide, client),
  };
};

const classical = (key: Identity.KeyPair) =>
  NodeTLS.createSecureContext({
    key: key.privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: certificate(key),
    minVersion: "TLSv1.3",
    ecdhCurve: "X25519",
  });

describe("the channel's keys and TLS", () => {
  it("keeps one key per file that only this user can read, and refuses one others can", () => {
    const first = keyAt("kernel.key");
    const again = keyAt("kernel.key");
    const file = NodePath.join(home, "identity", "kernel.key");
    const modes = {
      file: NodeFS.statSync(file).mode & 0o777,
      folder: NodeFS.statSync(NodePath.dirname(file)).mode & 0o777,
    };
    NodeFS.chmodSync(file, 0o644);
    const refused = Effect.runSync(Effect.flip(Identity.load(file)));

    expect(again.id).toBe(first.id);
    expect(first.id).toMatch(/^ed25519:[A-Za-z0-9_-]{43}$/);
    expect(keyAt("client.key").id).not.toBe(first.id);
    expect(modes).toEqual({ file: 0o600, folder: 0o700 });
    expect(refused._tag).toBe("KeyUnsafe");
  });

  it("refuses a secret file others can read or write, as it refuses such a key", async () => {
    const file = NodePath.join(home, "access", "devices.json");
    const store = Effect.runSync(
      Kernel.Settings.SecretStore.pipe(Effect.provide(FileSecretStore.layer)),
    );
    await Effect.runPromise(store.write(file, "{}"));
    const own = await Effect.runPromise(store.read(file));
    NodeFS.chmodSync(file, 0o644);
    const readable = await Effect.runPromise(Effect.flip(store.read(file)));
    NodeFS.chmodSync(file, 0o620);
    const writable = await Effect.runPromise(Effect.flip(store.read(file)));

    expect({ own, readable: readable.message, writable: writable.message }).toEqual({
      own: "{}",
      readable: `Cannot use the secret at ${file}: it can be reached by other users (its mode is 644). Make it this user's own with mode 600.`,
      writable: `Cannot use the secret at ${file}: it can be reached by other users (its mode is 620). Make it this user's own with mode 600.`,
    });
  });

  it("proves both keys with only the hybrid exchange, sends no server name, and gives both ends one phrase", async () => {
    const kernelKey = keyAt("kernel.key");
    const clientKey = keyAt("client.key");
    const { kernel, client } = handshake(
      Effect.runSync(Tls.secureContext(kernelKey)),
      Effect.runSync(Tls.secureContext(clientKey)),
    );
    await Promise.all([once(kernel, "secure"), once(client, "secureConnect")]);

    expect({
      kernelSees: Tls.peerKey(kernel),
      clientSees: Tls.peerKey(client),
      serverName: kernel.servername,
      sameBinding: Buffer.from(Tls.binding(kernel)).equals(Tls.binding(client)),
    }).toEqual({
      kernelSees: clientKey.id,
      clientSees: kernelKey.id,
      serverName: false,
      sameBinding: true,
    });
    kernel.destroy();
    client.destroy();
  });

  it("refuses a client that offers only X25519", async () => {
    const { kernel, client } = handshake(
      Effect.runSync(Tls.secureContext(keyAt("kernel.key"))),
      classical(keyAt("client.key")),
    );
    const [[kernelError], [clientError]] = await Promise.all([
      once(kernel, "error"),
      once(client, "error"),
    ]);

    expect(String(kernelError)).toContain("no suitable key share");
    expect(String(clientError)).toContain("handshake failure");
  });

  it("never offers a kernel X25519 alone", async () => {
    const { kernel, client } = handshake(
      classical(keyAt("kernel.key")),
      Effect.runSync(Tls.secureContext(keyAt("client.key"))),
    );
    const [[kernelError], [clientError]] = await Promise.all([
      once(kernel, "error"),
      once(client, "error"),
    ]);

    expect(String(kernelError)).toContain("no suitable key share");
    expect(String(clientError)).toContain("handshake failure");
  });
});

type Connection = Kernel.RemoteListener.RemoteConnection;

/** Answers a connection with its own opening line, then holds it open. */
const echo = (connection: Connection) =>
  Effect.andThen(connection.reply(connection.opening), connection.closed);

/**
 * Runs `test` with a kernel listening on a free port, whose connections are
 * put on `accepted` and served by `serve`. `another` opens one more listener
 * of the same kernel on a free port, for `route`.
 */
const listening = <A, E>(
  test: (listener: {
    readonly url: string;
    readonly kernel: Identity.KeyPair;
    readonly accepted: Queue.Queue<Connection>;
    readonly another: (route: string, host?: string) => Effect.Effect<string, never, Scope.Scope>;
  }) => Effect.Effect<A, E, Scope.Scope>,
  serve: (connection: Connection) => Effect.Effect<void> = echo,
) =>
  Effect.gen(function* () {
    const kernel = keyAt("kernel.key");
    const accepted = yield* Queue.unbounded<Connection>();
    const remote = yield* Kernel.RemoteListener.RemoteListener.pipe(
      Effect.provide(NodeRemoteListener.layer(kernel)),
    );
    const listen = (route?: string, host = "127.0.0.1") =>
      Effect.orDie(
        remote.listen(
          { enabled: true, host, port: 0 },
          (connection) =>
            Effect.gen(function* () {
              yield* Queue.offer(accepted, connection);
              yield* serve(connection);
            }),
          route === undefined ? undefined : { route },
        ),
      ).pipe(Effect.map(({ url }) => url));
    const url = yield* listen();
    return yield* test({ url, kernel, accepted, another: listen });
  }).pipe(Effect.scoped);

/** A WebSocket that never starts TLS: it opens, or fails with why it could not. */
const raw = (url: string, options?: ClientOptions) =>
  Effect.tryPromise({
    try: async () => {
      const ws = new WebSocket(url, CHANNEL_SUBPROTOCOL, options);
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await once(ws, "open");
      return { ws, closed };
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });

describe("the listener", () => {
  it("hands over a connection with the key TLS proved, its exporter and its opening line, uncompressed", async () => {
    const result = await Effect.runPromise(
      listening(({ url, kernel, accepted }) =>
        Effect.gen(function* () {
          const client = keyAt("client.key");
          const channel = yield* Effect.orDie(dial(url, Effect.runSync(Tls.secureContext(client))));
          yield* channel.send('{"_tag":"Connect"}\n');
          const connection = yield* Queue.take(accepted);
          return {
            kernelSeen: channel.kernel === kernel.id,
            peer: connection.peer === client.id,
            route: connection.route,
            opening: connection.opening,
            sameBinding: Buffer.from(connection.binding).equals(channel.binding),
            reply: yield* Effect.orDie(channel.reply),
            protocol: channel.ws.protocol,
            extensions: channel.ws.extensions,
          };
        }),
      ),
    );

    expect(result).toEqual({
      kernelSeen: true,
      peer: true,
      route: "direct",
      opening: '{"_tag":"Connect"}',
      sameBinding: true,
      reply: '{"_tag":"Connect"}',
      protocol: CHANNEL_SUBPROTOCOL,
      extensions: "",
    });
  });

  it("refuses a client that offers only X25519, an opening past 4 KiB and bytes sent after the opening", async () => {
    const result = await Effect.runPromise(
      listening(({ url, accepted }) =>
        Effect.gen(function* () {
          const client = keyAt("client.key");
          const context = Effect.runSync(Tls.secureContext(client));
          const downgraded = yield* Effect.flip(dial(url, classical(client)));
          const long = yield* Effect.orDie(dial(url, context));
          yield* long.send("a".repeat(5000));
          yield* Effect.promise(() => long.closed);
          const eager = yield* Effect.orDie(dial(url, context));
          yield* eager.send('{"_tag":"Connect"}\n{"_tag":"Connect"}\n');
          yield* Effect.promise(() => eager.closed);
          return { downgraded, handedOver: yield* Queue.size(accepted) };
        }),
      ),
    );

    expect(result).toEqual({ downgraded: expect.any(String), handedOver: 0 });
  });

  it("never hands over a client that shows no certificate, or one for an RSA or ECDSA P-256 key", async () => {
    const tls13 = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3", ecdhCurve: Tls.GROUP } as const;
    const contexts = [
      NodeTLS.createSecureContext(tls13),
      NodeTLS.createSecureContext({ ...tls13, ...foreignIdentity("rsa") }),
      NodeTLS.createSecureContext({ ...tls13, ...foreignIdentity("p-256") }),
    ];
    const result = await Effect.runPromise(
      listening(({ url, kernel, accepted }) =>
        Effect.gen(function* () {
          const reachedKernel = yield* Effect.forEach(contexts, (context) =>
            Effect.gen(function* () {
              const channel = yield* Effect.orDie(dial(url, context));
              yield* channel.send('{"_tag":"Connect"}\n');
              yield* Effect.promise(() => channel.closed);
              return channel.kernel === kernel.id;
            }),
          );
          return { reachedKernel, handedOver: yield* Queue.size(accepted) };
        }),
      ),
    );

    expect(result).toEqual({ reachedKernel: [true, true, true], handedOver: 0 });
  });

  it("delivers the last line it writes before it closes a connection", async () => {
    const result = await Effect.runPromise(
      listening(
        ({ url }) =>
          Effect.gen(function* () {
            const context = Effect.runSync(Tls.secureContext(keyAt("client.key")));
            const channel = yield* Effect.orDie(dial(url, context));
            yield* channel.send('{"_tag":"Connect"}\n');
            const reply = yield* Effect.orDie(channel.reply);
            yield* Effect.promise(() => channel.closed);
            return reply;
          }),
        (connection) => connection.reply("refused"),
      ),
    );

    expect(result).toBe("refused");
  });

  it("closes a connection the kernel took when it sends a line past 1 MiB, passing on none of what crossed it", async () => {
    let passedOn = 0;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const crossed = yield* Deferred.make<void>();
        return yield* listening(
          ({ url }) =>
            Effect.gen(function* () {
              const context = Effect.runSync(Tls.secureContext(keyAt("client.key")));
              const channel = yield* Effect.orDie(dial(url, context));
              yield* channel.send('{"_tag":"Connect"}\n');
              yield* Effect.orDie(channel.reply);
              const piece = "a".repeat(64 * 1024);
              const pieces = Kernel.RemoteListener.REQUEST_LIMIT / piece.length + 1;
              yield* Effect.forkScoped(
                Effect.forEach(
                  Array.from({ length: pieces }),
                  () =>
                    Effect.callback<void>((resume) => {
                      channel.tls.write(piece, () => resume(Effect.void));
                    }),
                  { discard: true },
                ),
              );
              return yield* Effect.raceFirst(
                Effect.as(
                  Effect.promise(() => channel.closed),
                  "closed",
                ),
                Effect.as(Deferred.await(crossed), "passed on"),
              );
            }),
          (connection) =>
            Effect.gen(function* () {
              yield* connection.reply(connection.opening);
              const socket = yield* connection.socket;
              yield* Socket.toStream(socket).pipe(
                Stream.runForEach((chunk) => {
                  passedOn += chunk.length;
                  return passedOn > Kernel.RemoteListener.REQUEST_LIMIT
                    ? Deferred.succeed(crossed, undefined)
                    : Effect.void;
                }),
                Effect.ignore,
              );
            }),
        );
      }),
    );

    expect(result).toBe("closed");
    expect(passedOn).toBeLessThanOrEqual(Kernel.RemoteListener.REQUEST_LIMIT);
  });

  it("refuses an upgrade to another path, without the channel's subprotocol, or from a web page", async () => {
    const result = await Effect.runPromise(
      listening(({ url }) =>
        Effect.gen(function* () {
          const context = Effect.runSync(Tls.secureContext(keyAt("client.key")));
          return {
            path: yield* Effect.flip(dial(url.replace("/ws", "/other"), context)),
            protocol: yield* Effect.flip(dial(url, context, "unblock.2")),
            page: yield* Effect.flip(raw(url, { origin: "https://evil.example" })),
          };
        }),
      ),
    );

    expect(result).toEqual({
      path: "Unexpected server response: 404",
      protocol: "Unexpected server response: 400",
      page: "Unexpected server response: 403",
    });
  });

  it("holds eight connections from one address still opening, from their TCP accept, and gives the handshake three seconds and the opening ten", async () => {
    const result = await Effect.runPromise(
      listening(({ url, accepted }) =>
        Effect.gen(function* () {
          const context = Effect.runSync(Tls.secureContext(keyAt("client.key")));
          const secured = yield* Effect.orDie(dial(url, context));
          const handshaking = yield* Effect.forEach(Array.from({ length: 7 }), () =>
            Effect.orDie(raw(url)),
          );
          const ninth = yield* Effect.flip(raw(url));
          yield* TestClock.adjust("3 seconds");
          yield* Effect.promise(() =>
            Promise.all(handshaking.map((connection) => connection.closed)),
          );
          yield* secured.send('{"_tag":"Connect"}\n');
          const handedOver = (yield* Queue.take(accepted)).opening;

          const silent = yield* Effect.orDie(dial(url, context));
          yield* TestClock.adjust("10 seconds");
          yield* Effect.promise(() => silent.closed);

          const port = Number(new URL(url).port);
          const bare = yield* Effect.forEach(Array.from({ length: 7 }), () =>
            Effect.promise(async () => {
              const socket = NodeNet.connect(port, "127.0.0.1");
              await once(socket, "connect");
              return socket;
            }),
          );
          const afterBare = yield* Effect.flip(raw(url));
          for (const socket of bare) socket.destroy();
          secured.ws.terminate();
          return { ninth, handedOver, afterBare };
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      ninth: expect.stringMatching(/socket hang up|ECONNRESET/),
      handedOver: '{"_tag":"Connect"}',
      afterBare: expect.stringMatching(/socket hang up|ECONNRESET/),
    });
  });

  it("shares the eight per address across listeners, counting an IPv4-mapped address as its IPv4 one, and labels each connection with its listener's route", async () => {
    const result = await Effect.runPromise(
      listening(({ url, accepted, another }) =>
        Effect.gen(function* () {
          const tailnet = yield* another("tailscale", "::ffff:127.0.0.1");
          const context = Effect.runSync(Tls.secureContext(keyAt("client.key")));
          const secured = yield* Effect.orDie(dial(tailnet, context));
          yield* secured.send('{"_tag":"Connect"}\n');
          const { route, address } = yield* Queue.take(accepted);
          const held = yield* Effect.forEach(Array.from({ length: 7 }), () =>
            Effect.orDie(raw(url)),
          );
          const ninth = yield* Effect.flip(raw(tailnet));
          for (const connection of held) connection.ws.terminate();
          secured.ws.terminate();
          return { route, address, ninth };
        }),
      ),
    );

    expect(result).toEqual({
      route: "tailscale",
      address: "127.0.0.1",
      ninth: expect.stringMatching(/socket hang up|ECONNRESET/),
    });
  });

  it("keeps a refused connection that stops reading counted until it is cut off a second later", async () => {
    const result = await Effect.runPromise(
      listening(
        ({ url }) =>
          Effect.gen(function* () {
            const context = Effect.runSync(Tls.secureContext(keyAt("client.key")));
            const refused = yield* Effect.forEach(Array.from({ length: 8 }), () =>
              Effect.gen(function* () {
                const channel = yield* Effect.orDie(dial(url, context));
                // The refusal's close can arrive with the reply, before the pause; never answer it.
                channel.ws.close = () => undefined;
                channel.ws.terminate = () => undefined;
                yield* channel.send('{"_tag":"Connect"}\n');
                yield* Effect.orDie(channel.reply);
                channel.ws.pause();
                return channel;
              }),
            );
            const whileHeld = yield* Effect.flip(raw(url));
            yield* TestClock.adjust("1 second");
            for (const channel of refused) channel.ws.resume();
            yield* Effect.promise(() => Promise.all(refused.map((channel) => channel.closed)));
            const afterwards = yield* Effect.orDie(raw(url));
            afterwards.ws.terminate();
            return { whileHeld, afterwards: afterwards.ws.protocol };
          }),
        (connection) => connection.reply("refused"),
      ).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      whileHeld: expect.stringMatching(/socket hang up|ECONNRESET/),
      afterwards: CHANNEL_SUBPROTOCOL,
    });
  });

  it.runIf(process.platform === "linux")(
    "closes the thirty-third connection still opening at once, from whichever address and on whichever listener",
    async () => {
      const result = await Effect.runPromise(
        listening(({ url, another }) =>
          Effect.gen(function* () {
            const waiting = yield* Effect.forEach(Array.from({ length: 32 }), (_, index) =>
              Effect.orDie(raw(url, { localAddress: `127.0.0.${2 + Math.floor(index / 8)}` })),
            );
            const tailnet = yield* another("tailscale");
            const thirtyThird = yield* Effect.flip(raw(tailnet, { localAddress: "127.0.0.6" }));
            for (const connection of waiting) connection.ws.terminate();
            return thirtyThird;
          }),
        ),
      );

      expect(result).toMatch(/socket hang up|ECONNRESET/);
    },
  );

  it("pairs a device with a code over the channel, serves it the kernel protocol, and takes only the key a client proved, not a paired one it shows after its own", async () => {
    const kernelKey = keyAt("kernel.key");
    const devicesFile = NodePath.join(home, "access", "devices.json");
    const kernel = Kernel.Remote.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(Kernel.Commands.layer, Kernel.Streams.layer)),
      Layer.provideMerge(
        Layer.succeed(
          Kernel.Credentials.Credentials,
          Kernel.Credentials.make("http://127.0.0.1:0/mcp", ""),
        ),
      ),
      Layer.provideMerge(Kernel.Devices.layer),
      Layer.provideMerge(Kernel.Registry.layer),
      Layer.provideMerge(
        Layer.succeed(Kernel.ExtensionHost.ExtensionHost, {
          list: Effect.succeed([]),
          watch: Stream.empty,
          unloading: Effect.succeed([]),
        }),
      ),
      Layer.provideMerge(
        Layer.effect(
          Kernel.Start.Start,
          Effect.tap(Kernel.Start.make, (start) => start.finish),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(Kernel.MachineIdentity.MachineIdentity, {
          id: Schema.decodeSync(MachineId)(kernelKey.id),
        }),
      ),
      Layer.provide(Layer.succeed(Kernel.Devices.DevicesConfig, { file: devicesFile })),
      Layer.provide(
        Layer.succeed(Kernel.KernelProcess.KernelProcess, {
          info: Effect.succeed({ version: "0.0.0", pid: 1, startedAt: 0 }),
          stop: Effect.void,
        }),
      ),
      Layer.provide(NodeRemoteListener.layer(kernelKey)),
      Layer.provide(FileSecretStore.layer),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const machine = (yield* Kernel.Devices.Devices).forExtension({
          id: Schema.decodeSync(ExtensionId)("machines"),
          manifest: { name: "machines", version: "1", capabilities: ["devices"] },
        });
        const { url } = yield* machine.listen({ enabled: true, host: "127.0.0.1", port: 0 });
        const { code } = yield* machine.pair({
          level: "read-only",
          by: { who: "person", level: "full-access" },
        });
        const client = keyAt("client.key");
        const channel = yield* Effect.orDie(dial(url, Effect.runSync(Tls.secureContext(client))));
        yield* channel.send(`${JSON.stringify({ _tag: "Redeem", code, name: "laptop" })}\n`);
        const reply = Schema.decodeUnknownSync(Schema.fromJsonString(Reply))(
          yield* Effect.orDie(channel.reply),
        );
        const impostor = keyAt("impostor.key");
        const chained = NodeTLS.createSecureContext({
          key: impostor.privateKey.export({ type: "pkcs8", format: "pem" }),
          cert: `${certificate(impostor)}${certificate(client)}`,
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          ecdhCurve: Tls.GROUP,
        });
        const posing = yield* Effect.orDie(dial(url, chained));
        yield* posing.send('{"_tag":"Connect"}\n');
        const posed = Schema.decodeUnknownSync(Schema.fromJsonString(Reply))(
          yield* Effect.orDie(posing.reply),
        );
        const socket = yield* NodeSocket.fromDuplex(Effect.succeed(channel.tls), {
          disableReconnects: true,
        });
        const protocol = yield* Layer.build(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(serialization),
            Layer.provide(Layer.succeed(Socket.Socket, socket)),
          ),
        );
        const rpc = yield* RpcClient.make(KernelRpcs).pipe(Effect.provideContext(protocol));
        return {
          reply,
          posed: posed._tag === "Refused" ? posed.reason : posed._tag,
          commands: yield* rpc["command.list"](),
          fileMode: NodeFS.statSync(devicesFile).mode & 0o777,
        };
      }).pipe(Effect.scoped, Effect.provide(kernel)),
    );

    expect(result).toEqual({
      reply: {
        _tag: "Accepted",
        machine: keyAt("kernel.key").id,
        device: keyAt("client.key").id,
        level: "read-only",
        pairedAt: expect.any(Number),
        kind: "client",
      },
      posed: "unpaired",
      commands: [],
      fileMode: 0o600,
    });
  });
});

/**
 * A server on 127.0.0.1 that never answers a client: a TCP port that never
 * upgrades, a WebSocket that never starts TLS, or one that answers TLS with
 * garbage. `arrived` resolves once the client connected, or sent its first
 * WebSocket message.
 */
const silent = (kind: "tcp" | "websocket" | "garbage") =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const { promise: arrived, resolve: reached } = Promise.withResolvers<void>();
      if (kind === "tcp") {
        const server = NodeNet.createServer(() => reached());
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { port } = server.address() as NodeNet.AddressInfo;
        return { url: `ws://127.0.0.1:${port}/ws`, arrived, close: () => server.close() };
      }
      const server = new WebSocketServer({
        host: "127.0.0.1",
        port: 0,
        handleProtocols: () => CHANNEL_SUBPROTOCOL,
      });
      server.on("connection", (ws) => {
        ws.once("message", () => {
          if (kind === "garbage") ws.send(Buffer.from("not TLS at all\n"));
          reached();
        });
      });
      await once(server, "listening");
      const { port } = server.address() as NodeNet.AddressInfo;
      return { url: `ws://127.0.0.1:${port}/ws`, arrived, close: () => server.close() };
    }),
    ({ close }) => Effect.sync(close),
  );

const machineKey = Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(43)}`);

/** How `Remote.connect` to `url` ends, after the clock moves `wait` once the server is reached. */
const connectEnds = (
  server: Effect.Success<ReturnType<typeof silent>>,
  wait: Parameters<typeof TestClock.adjust>[0],
) =>
  Effect.gen(function* () {
    const attempt = yield* Remote.connect({
      url: server.url,
      key: keyAt("client.key"),
      pin: { _tag: "Key", id: machineKey },
      open: { _tag: "Connect" },
    }).pipe(Effect.scoped, Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => server.arrived);
    yield* TestClock.adjust(wait);
    return (yield* Fiber.join(attempt)).message;
  });

describe("the client", () => {
  it("reports a missing reply when the last address received the link code before the overall timeout", async () => {
    const result = await Effect.runPromise(
      listening(
        ({ url, kernel, accepted }) =>
          Effect.gen(function* () {
            const earlier = yield* Effect.forEach(Array.from({ length: 7 }), () => silent("tcp"));
            const dialer = yield* Kernel.RemoteDialer.RemoteDialer.pipe(
              Effect.provide(NodeRemoteDialer.layer(keyAt("client.key"))),
            );
            const attempt = yield* dialer
              .dial({
                urls: [...earlier.map((server) => server.url), url],
                pin: { _tag: "Key", id: Schema.decodeSync(MachineId)(kernel.id) },
                open: {
                  _tag: "Redeem",
                  code: "ul1-aaaaaaaaaaaaaaaaaaaaaaaaaa-aaaaaaaaaaaaaaaa",
                  name: "laptop",
                },
              })
              .pipe(Effect.flip, Effect.forkChild);
            for (const server of earlier) {
              yield* Effect.promise(() => server.arrived);
              yield* TestClock.adjust("3 seconds");
            }
            const { opening } = yield* Queue.take(accepted);
            yield* TestClock.adjust("9 seconds");
            return {
              opening: Schema.decodeSync(Schema.fromJsonString(Open))(opening)._tag,
              reason: (yield* Fiber.join(attempt)).reason,
            };
          }),
        (connection) => connection.closed,
      ).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result).toEqual({ opening: "Redeem", reason: "no-answer" });
  });

  it("gives up after ten seconds, as unreachable before the WebSocket opens and with its own line after", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const tcp = yield* silent("tcp");
        const websocket = yield* silent("websocket");
        return {
          tcp: yield* connectEnds(tcp, "10 seconds"),
          websocket: yield* connectEnds(websocket, "10 seconds"),
          url: websocket.url,
          tcpUrl: tcp.url,
        };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      tcp: `Can't reach ${result.tcpUrl}.`,
      websocket: `The machine at ${result.url} took the connection but didn't answer within ten seconds.`,
      url: expect.any(String),
      tcpUrl: expect.any(String),
    });
  });

  it("says a machine whose handshake fails on this side couldn't prove it is the one paired with", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const garbage = yield* silent("garbage");
        return { message: yield* connectEnds(garbage, "0 seconds"), url: garbage.url };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(result.message).toBe(
      `The machine at ${result.url} couldn't prove it is the one you paired with: the secure handshake failed. Someone may be in the middle, or one side needs updating.`,
    );
  });
});
