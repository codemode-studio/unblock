import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";

const UNACKED_CHUNKS_MOST = 8;

type Receive = Parameters<RpcServer.Protocol["Service"]["run"]>[0];
const notRunning: Receive = () => Effect.void;

/**
 * Effect's server waits for a chunk's Ack before it sends the next one, so a
 * stream to a distant client moves one chunk per round trip. This acknowledges
 * chunks on the client's behalf while fewer than `UNACKED_CHUNKS_MOST` are on
 * their way, and lets the client's own Acks through once that many are.
 */
export const windowed = (
  protocol: RpcServer.Protocol["Service"],
): RpcServer.Protocol["Service"] => {
  const clients = new Map<number, Map<string, number>>();
  let receive = notRunning;
  const forget = (clientId: number, requestId: string) => {
    const streams = clients.get(clientId);
    streams?.delete(requestId);
    if (streams?.size === 0) clients.delete(clientId);
  };
  return {
    ...protocol,
    run: (write) => {
      receive = write;
      return protocol.run((clientId, message) => {
        if (message._tag === "Interrupt") forget(clientId, String(message.requestId));
        if (message._tag !== "Ack") return write(clientId, message);
        const streams = clients.get(clientId);
        const requestId = String(message.requestId);
        const unacked = streams?.get(requestId);
        if (streams === undefined || unacked === undefined) return write(clientId, message);
        streams.set(requestId, unacked - 1);
        return unacked < UNACKED_CHUNKS_MOST ? Effect.void : write(clientId, message);
      });
    },
    send: (clientId, response, transferables) => {
      const send = protocol.send(clientId, response, transferables);
      if (response._tag === "Exit") forget(clientId, String(response.requestId));
      if (response._tag !== "Chunk") return send;
      const requestId = String(response.requestId);
      const streams = clients.get(clientId) ?? new Map<string, number>();
      clients.set(clientId, streams);
      const unacked = (streams.get(requestId) ?? 0) + 1;
      streams.set(requestId, unacked);
      return unacked >= UNACKED_CHUNKS_MOST
        ? send
        : Effect.andThen(
            send,
            Effect.suspend(() => receive(clientId, { _tag: "Ack", requestId: response.requestId })),
          );
    },
  };
};

/** The protocol `layer` provides, with several chunks of a stream on their way at once. */
export const layerWindowed = <E, R>(layer: Layer.Layer<RpcServer.Protocol, E, R>) =>
  Layer.effect(RpcServer.Protocol, Effect.map(RpcServer.Protocol, windowed)).pipe(
    Layer.provide(layer),
  );
