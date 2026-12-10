import type * as NodeHttp from "node:http";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";

import { CHANNEL_SUBPROTOCOL, ListenFailed, OPENING_LIMIT } from "@ade/contracts/machine";
import { RemoteListener } from "@ade/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { createWebSocketStream, type WebSocket, WebSocketServer } from "ws";

import { readLine } from "./channel/lines.ts";
import * as Tls from "./channel/tls.ts";
import type { KeyPair } from "./identity.ts";

/** Connections still in their handshake or opening line, past which more are closed at once. */
export const PENDING_LIMIT = 32;
/** From the upgrade to a whole opening line. */
export const OPENING_DEADLINE = "10 seconds";
const MAX_PAYLOAD = 256 * 1024;

const offersChannel = (header: string | undefined) =>
  header?.split(",").some((protocol) => protocol.trim() === CHANNEL_SUBPROTOCOL) === true;

const refuseUpgrade = (socket: Duplex, status: string) => {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
};

const failureOf = (address: string, error: unknown) => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  const reason =
    code === "EADDRINUSE"
      ? "in-use"
      : code === "EACCES" || code === "EPERM"
        ? "not-permitted"
        : "other";
  return new ListenFailed({ reason, address, detail });
};

const urlOf = (host: string, port: number) =>
  `ws://${host.includes(":") ? `[${host}]` : host}:${port}/ws`;

/** Settles once the handshake is done, or fails when the socket closes first. */
const secured = (tls: TLSSocket) =>
  Effect.callback<void, "closed">((resume) => {
    const onSecure = () => {
      tls.off("close", onClose);
      resume(Effect.void);
    };
    const onClose = () => {
      tls.off("secure", onSecure);
      resume(Effect.fail("closed"));
    };
    tls.once("secure", onSecure);
    tls.once("close", onClose);
    return Effect.sync(() => {
      tls.off("secure", onSecure);
      tls.off("close", onClose);
    });
  });

/**
 * Ends a connection after what was written to it, such as a refusal, has
 * reached the peer: TLS says it is done, then the WebSocket closes with its
 * own handshake and timeout.
 */
const closing = (ws: WebSocket, tls: TLSSocket) =>
  Effect.callback<void>((resume) => {
    if (ws.readyState === ws.CLOSED) return resume(Effect.void);
    ws.once("close", () => resume(Effect.void));
    tls.end(() => ws.close());
  });

/**
 * Listens for devices: a WebSocket at `/ws` with the `ade.1` subprotocol and
 * no compression, carrying TLS 1.3 with the kernel's key. Only the
 * subprotocol is read from the upgrade's headers. A connection that is still
 * in its handshake or opening line counts against `PENDING_LIMIT`, and is
 * closed when its line has not arrived `OPENING_DEADLINE` after the upgrade.
 */
export const layer = (key: KeyPair) =>
  Layer.succeed(RemoteListener.RemoteListener, {
    listen: (address, accept) =>
      Effect.gen(function* () {
        const label = `${address.host}:${address.port}`;
        const context = yield* Tls.secureContext(key).pipe(
          Effect.mapError(
            (error) => new ListenFailed({ reason: "crypto", address: label, detail: error.detail }),
          ),
        );
        const run = yield* FiberSet.makeRuntime<Scope.Scope>();
        const wss = new WebSocketServer({
          noServer: true,
          perMessageDeflate: false,
          maxPayload: MAX_PAYLOAD,
          clientTracking: false,
          handleProtocols: () => CHANNEL_SUBPROTOCOL,
        });
        let pending = 0;

        const connection = (request: NodeHttp.IncomingMessage, socket: Duplex, head: Buffer) =>
          Effect.gen(function* () {
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              pending -= 1;
            };
            let ws: WebSocket | undefined;
            let tls: TLSSocket | undefined;
            const teardown = () => {
              release();
              tls?.destroy();
              if (ws === undefined) socket.destroy();
              else ws.terminate();
            };
            yield* Effect.addFinalizer(() => Effect.sync(teardown));

            const opened = yield* Effect.gen(function* () {
              yield* Effect.forkScoped(
                Effect.andThen(Effect.sleep(OPENING_DEADLINE), Effect.sync(teardown)),
                { startImmediately: true },
              );
              const upgraded = yield* Effect.callback<WebSocket, "closed">((resume) => {
                socket.once("close", () => resume(Effect.fail("closed")));
                wss.handleUpgrade(request, socket, head, (client) =>
                  resume(Effect.succeed(client)),
                );
              });
              ws = upgraded;
              const stream = createWebSocketStream(upgraded);
              const secure = Tls.serverSocket(stream, context);
              tls = secure;
              upgraded.on("close", teardown);
              stream.on("error", teardown);
              secure.on("error", teardown);
              secure.on("close", teardown);
              yield* secured(secure);
              const peer = Tls.peerKey(secure);
              if (peer === undefined) return yield* Effect.fail("closed" as const);
              const opening = yield* readLine(secure, OPENING_LIMIT);
              if (secure.readableLength > 0) return yield* Effect.fail("closed" as const);
              return {
                ws: upgraded,
                tls: secure,
                peer,
                opening,
                binding: Tls.binding(secure),
              };
            }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(release)));

            const closed = yield* Deferred.make<void>();
            const { tls: secure } = opened;
            const early = () => {
              if (secure.readableLength > 0) teardown();
            };
            secure.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
            secure.on("readable", early);
            early();
            yield* accept({
              peer: opened.peer,
              binding: opened.binding,
              route: "direct",
              opening: opened.opening,
              reply: (line) => Effect.sync(() => void secure.write(`${line}\n`)),
              closed: Deferred.await(closed),
              socket: Effect.suspend(() => {
                secure.off("readable", early);
                return NodeSocket.fromDuplex(Effect.succeed(secure), { disableReconnects: true });
              }),
            });
            yield* closing(opened.ws, secure);
          }).pipe(Effect.scoped, Effect.ignore);

        const server = createServer((_, response) => {
          response.writeHead(404).end();
        });
        server.on("upgrade", (request: NodeHttp.IncomingMessage, socket: Duplex, head: Buffer) => {
          socket.on("error", () => socket.destroy());
          if (pending >= PENDING_LIMIT) return void socket.destroy();
          if (request.url !== "/ws") return refuseUpgrade(socket, "404 Not Found");
          if (!offersChannel(request.headers["sec-websocket-protocol"])) {
            return refuseUpgrade(socket, "400 Bad Request");
          }
          pending += 1;
          run(connection(request, socket, head));
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            server.close();
            server.closeAllConnections();
          }),
        );
        const port = yield* Effect.callback<number, ListenFailed>((resume) => {
          const onError = (error: Error) => resume(Effect.fail(failureOf(label, error)));
          server.once("error", onError);
          server.listen(address.port, address.host, () => {
            server.off("error", onError);
            server.on("error", (error) => run(Effect.logWarning(failureOf(label, error).message)));
            const bound = server.address();
            resume(Effect.succeed(typeof bound === "object" && bound !== null ? bound.port : 0));
          });
        });
        return { url: urlOf(address.host, port) };
      }),
  });
