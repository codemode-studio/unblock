// Adapted from Effect's @effect/platform-node-shared 4.2.1 (https://github.com/Effect-TS/effect),
// src/NodeSocketServer.ts: its Unix socket server, `make` and the connection handling in `run`.
// Copyright (c) 2023 Effectful Technologies Inc. MIT License: see apps/cli/LICENSE-EFFECT.
// Changed for Unblock: it stops listening before it closes a connection, destroys its connections
// instead of flushing them, offers `dropStalled`, and logs a client that went away at debug.

import * as NodeNet from "node:net";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

const clientWentAway = (defect: unknown) => {
  if (!Socket.isSocketError(defect)) return undefined;
  const { reason } = defect;
  if (reason._tag !== "SocketReadError" && reason._tag !== "SocketWriteError") return undefined;
  const code = Predicate.hasProperty(reason.cause, "code") ? reason.cause.code : undefined;
  return code === "ECONNRESET" || code === "EPIPE" ? code : undefined;
};

const opened = (connection: NodeNet.Socket, failedWith: () => Error | undefined) =>
  Effect.acquireRelease(
    Effect.suspend((): Effect.Effect<NodeNet.Socket, Socket.SocketError> => {
      const error = failedWith();
      if (error !== undefined) {
        return Effect.fail(
          new Socket.SocketError({
            reason: new Socket.SocketOpenError({ kind: "Unknown", cause: error }),
          }),
        );
      }
      if (connection.closed) {
        return Effect.fail(
          new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }),
        );
      }
      return Effect.succeed(connection);
    }),
    (each) =>
      Effect.sync(() => {
        if (!each.closed) each.destroySoon();
      }),
  );

/**
 * The kernel's Unix socket, as `NodeSocketServer.make` serves one except for
 * how it stops. It stops listening, which removes the socket file, before it
 * closes a single connection, so a client whose connection the kernel closed
 * as it stopped finds nothing answering on the socket. And a client that
 * stopped reading cannot keep it from stopping: `dropStalled`, which the kernel
 * runs as a stop begins, destroys each connection whose writes wait for the
 * client to read, since the protocol's shutdown waits for those writes, and the
 * connections still open at the end are destroyed instead of flushed.
 */
export const make = (path: string) => {
  const open = new Set<NodeNet.Socket>();
  const dropStalled = () => {
    for (const connection of open) {
      if (connection.writableNeedDrain) connection.destroy();
    }
  };
  const layer = Layer.effect(
    SocketServer.SocketServer,
    Effect.gen(function* () {
      const server = NodeNet.createServer({ pauseOnConnect: true });
      const waiting = new Set<NodeNet.Socket>();
      let accept = (connection: NodeNet.Socket) => {
        const forget = () => waiting.delete(connection);
        waiting.add(connection);
        connection.once("close", forget);
        connection.once("error", forget);
      };
      server.on("connection", (connection: NodeNet.Socket) => {
        open.add(connection);
        connection.once("close", () => open.delete(connection));
        accept(connection);
      });
      const gone = yield* Deferred.make<void>();
      server.once("close", () => Deferred.doneUnsafe(gone, Exit.void));
      const closeAll = () => {
        if (server.listening) server.close();
        for (const connection of open) connection.destroy();
      };
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          closeAll();
          return Deferred.await(gone);
        }),
      );
      yield* Effect.callback<void, SocketServer.SocketServerError>((resume) => {
        const failed = (cause: Error) =>
          resume(
            Effect.fail(
              new SocketServer.SocketServerError({
                reason: new SocketServer.SocketServerOpenError({ cause }),
              }),
            ),
          );
        server.once("error", failed);
        server.listen(path, () => {
          server.off("error", failed);
          resume(Effect.void);
        });
      });
      yield* Effect.logInfo(`Kernel listening on ${path}`);

      const run = Effect.fnUntraced(function* <R, E, _>(
        handler: (socket: Socket.Socket) => Effect.Effect<_, E, R>,
      ) {
        const connections = yield* Scope.make();
        const services = Context.omit(Scope.Scope)(yield* Effect.context<R>());
        const track = Fiber.runIn(connections);
        accept = (connection) => {
          let error: Error | undefined;
          connection.on("error", (cause) => {
            error = cause;
          });
          NodeSocket.fromDuplex(
            opened(connection, () => error),
            { disableReconnects: true },
          ).pipe(
            Effect.flatMap(handler),
            Effect.scoped,
            Effect.as("closed"),
            Effect.catchDefect((defect) => {
              const code = clientWentAway(defect);
              return code === undefined ? Effect.die(defect) : Effect.succeed(code);
            }),
            Effect.flatMap((reason) =>
              Effect.logDebug("Local connection ended").pipe(Effect.annotateLogs({ reason })),
            ),
            Effect.ignoreCause({ log: "Unhandled", message: "Unhandled error in SocketServer" }),
            Effect.runForkWith(Context.add(services, NodeSocket.NetSocket, connection)),
            track,
          );
        };
        for (const connection of waiting) {
          waiting.delete(connection);
          accept(connection);
        }
        return yield* Effect.callback<never>(() =>
          Effect.suspend(() => {
            closeAll();
            return Scope.close(connections, Exit.void);
          }),
        );
      });

      return SocketServer.SocketServer.of({ address: NetAddress.unixPathAddress(path), run });
    }),
  );
  return { layer, dropStalled };
};
