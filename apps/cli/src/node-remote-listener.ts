import type * as NodeHttp from "node:http";
import { createServer } from "node:http";
import type * as NodeNet from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";

import { CHANNEL_SUBPROTOCOL, ListenFailed, OPENING_LIMIT } from "@unblock/contracts/machine";
import { RemoteListener } from "@unblock/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { createWebSocketStream, type WebSocket, WebSocketServer } from "ws";

import { capLines, readLine } from "./channel/lines.ts";
import * as Tls from "./channel/tls.ts";
import type { KeyPair } from "./identity.ts";

/**
 * Connections not yet let in, from the TCP accept until the kernel takes the
 * stream or the socket closes, past which more are closed at once.
 */
export const PENDING_LIMIT = 32;
/** The part of `PENDING_LIMIT` one remote address may hold. */
export const PENDING_PER_ADDRESS = 8;
/** From the TCP accept to the end of the upgrade request's headers, and its whole request. */
const REQUEST_DEADLINE_MS = 5_000;
/** From the upgrade to the end of the TLS handshake. */
export const HANDSHAKE_DEADLINE = "3 seconds";
/** From the upgrade to a whole opening line. */
export const OPENING_DEADLINE = "10 seconds";
/** How long a closing connection may take to finish the WebSocket close handshake. */
export const CLOSE_GRACE = "1 second";
/** Sockets open at once: as many as the kernel lets in, and those still pending. */
const OPEN_LIMIT = 256 + PENDING_LIMIT;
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
        : code === "EADDRNOTAVAIL"
          ? "no-address"
          : "other";
  return new ListenFailed({ reason, address, detail });
};

/** `address` with an IPv4-mapped IPv6 address written as the IPv4 address it is. */
const unmapped = (address: string) =>
  /^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(address) ? address.slice("::ffff:".length) : address;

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
 * Lets what was written to a connection, such as a refusal, reach the peer:
 * TLS says it is done, then the WebSocket closes with its own handshake,
 * given `CLOSE_GRACE` before the caller tears the socket down.
 */
const closing = (ws: WebSocket, tls: TLSSocket) =>
  Effect.callback<void>((resume) => {
    if (ws.readyState === ws.CLOSED) return resume(Effect.void);
    ws.once("close", () => resume(Effect.void));
    tls.end(() => ws.close());
  }).pipe(Effect.timeoutOrElse({ duration: CLOSE_GRACE, orElse: () => Effect.void }));

/**
 * Listens for devices: a WebSocket at `/ws` with the `unblock.1` subprotocol and
 * no compression, carrying TLS 1.3 with the kernel's key. Only the
 * subprotocol and whether there is an `Origin` are read from the upgrade's
 * headers; any `Origin` is refused, since only web pages send one. A
 * connection counts against `PENDING_LIMIT` and `PENDING_PER_ADDRESS`, which
 * every listener of the layer shares, by its address with an IPv4-mapped one
 * as plain IPv4, from its TCP accept until the kernel
 * takes its stream or it closes, and is
 * closed when its handshake has not finished `HANDSHAKE_DEADLINE`, or its
 * opening line arrived `OPENING_DEADLINE`, after the upgrade. Once the kernel
 * has its stream, a line past `REQUEST_LIMIT` closes it.
 */
export const layer = (key: KeyPair) =>
  Layer.sync(RemoteListener.RemoteListener, () => {
    let pending = 0;
    const pendingFrom = new Map<string, number>();
    return {
      listen: (address, accept, options) =>
        Effect.gen(function* () {
          const label = `${address.host}:${address.port}`;
          const { route = "direct" } = options ?? {};
          const context = yield* Tls.secureContext(key).pipe(
            Effect.mapError(
              (error) =>
                new ListenFailed({ reason: "crypto", address: label, detail: error.detail }),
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
          const counts = new WeakMap<
            Duplex,
            { readonly from: string; readonly release: () => void }
          >();

          const counted = (socket: NodeNet.Socket) => {
            const from = unmapped(socket.remoteAddress ?? "");
            const mine = pendingFrom.get(from) ?? 0;
            if (pending >= PENDING_LIMIT || mine >= PENDING_PER_ADDRESS) return false;
            pending += 1;
            pendingFrom.set(from, mine + 1);
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              pending -= 1;
              const left = (pendingFrom.get(from) ?? 1) - 1;
              if (left === 0) pendingFrom.delete(from);
              else pendingFrom.set(from, left);
            };
            counts.set(socket, { from, release });
            socket.once("close", release);
            return true;
          };

          const connection = (request: NodeHttp.IncomingMessage, socket: Duplex, head: Buffer) =>
            Effect.gen(function* () {
              const { from, release } = counts.get(socket) ?? {
                from: "",
                release: () => undefined,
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
              const reached = unmapped(request.socket.localAddress ?? "");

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
                yield* secured(secure).pipe(
                  Effect.timeoutOrElse({
                    duration: HANDSHAKE_DEADLINE,
                    orElse: () => Effect.fail("closed" as const),
                  }),
                );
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
                  session: Tls.session(secure),
                };
              }).pipe(Effect.scoped);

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
                session: opened.session,
                route: typeof route === "string" ? route : route(reached),
                address: from,
                opening: opened.opening,
                reply: (line) => Effect.sync(() => void secure.write(`${line}\n`)),
                ask: (line) =>
                  Effect.suspend(() => {
                    secure.off("readable", early);
                    secure.write(`${line}\n`);
                    return readLine(secure, OPENING_LIMIT);
                  }).pipe(
                    Effect.filterOrFail(() => secure.readableLength === 0),
                    Effect.mapError(() => "closed" as const),
                    Effect.ensuring(
                      Effect.sync(() => {
                        secure.on("readable", early);
                        early();
                      }),
                    ),
                  ),
                closed: Deferred.await(closed),
                socket: Effect.suspend(() => {
                  secure.off("readable", early);
                  release();
                  const capped = capLines(secure, RemoteListener.REQUEST_LIMIT, () => {
                    run(
                      Effect.logWarning(
                        `Closed a connection from ${from}: it sent a line longer than ${RemoteListener.REQUEST_LIMIT} bytes.`,
                      ),
                    );
                    teardown();
                  });
                  return NodeSocket.fromDuplex(Effect.succeed(capped), { disableReconnects: true });
                }),
              });
              yield* closing(opened.ws, secure);
            }).pipe(Effect.scoped, Effect.ignore);

          const server = createServer(
            {
              headersTimeout: REQUEST_DEADLINE_MS,
              requestTimeout: REQUEST_DEADLINE_MS,
              connectionsCheckingInterval: 1_000,
            },
            (_, response) => {
              response.writeHead(404, { Connection: "close" }).end();
            },
          );
          server.maxConnections = OPEN_LIMIT;
          server.on("connection", (socket: NodeNet.Socket) => {
            if (!counted(socket)) socket.destroy();
          });
          server.on(
            "upgrade",
            (request: NodeHttp.IncomingMessage, socket: Duplex, head: Buffer) => {
              socket.on("error", () => socket.destroy());
              if (request.url !== "/ws") return refuseUpgrade(socket, "404 Not Found");
              if (request.headers.origin !== undefined)
                return refuseUpgrade(socket, "403 Forbidden");
              if (!offersChannel(request.headers["sec-websocket-protocol"])) {
                return refuseUpgrade(socket, "400 Bad Request");
              }
              run(connection(request, socket, head));
            },
          );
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
              server.on("error", (error) =>
                run(Effect.logWarning(failureOf(label, error).message)),
              );
              const bound = server.address();
              resume(Effect.succeed(typeof bound === "object" && bound !== null ? bound.port : 0));
            });
          });
          return { url: urlOf(address.host, port) };
        }),
    };
  });
