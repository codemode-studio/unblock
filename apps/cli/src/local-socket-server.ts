import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

const clientWentAway = (defect: unknown) => {
  if (!Socket.isSocketError(defect)) return undefined;
  const { reason } = defect;
  if (reason._tag !== "SocketReadError" && reason._tag !== "SocketWriteError") return undefined;
  const code = Predicate.hasProperty(reason.cause, "code") ? reason.cause.code : undefined;
  return code === "ECONNRESET" || code === "EPIPE" ? code : undefined;
};

export const layer = (path: string) =>
  Layer.effect(
    SocketServer.SocketServer,
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.make({ path });
      yield* Effect.logInfo(`Kernel listening on ${path}`);
      return SocketServer.SocketServer.of({
        ...server,
        run: (handler) =>
          server.run((socket) =>
            handler(socket).pipe(
              Effect.as("closed"),
              Effect.catchDefect((defect) => {
                const code = clientWentAway(defect);
                return code === undefined ? Effect.die(defect) : Effect.succeed(code);
              }),
              Effect.flatMap((reason) =>
                Effect.logDebug("Local connection ended").pipe(Effect.annotateLogs({ reason })),
              ),
            ),
          ),
      });
    }),
  );
