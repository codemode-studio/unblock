import { once } from "node:events";
import type { SecureContext } from "node:tls";

import { CHANNEL_SUBPROTOCOL, OPENING_LIMIT } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import { createWebSocketStream, WebSocket } from "ws";

import { readLine } from "../src/channel/lines.ts";
import * as Tls from "../src/channel/tls.ts";

/**
 * The smallest client end of a channel, for tests: a WebSocket with the
 * channel's subprotocol, TLS inside it with `context`, torn down together. It
 * does not check the kernel's key; a real client compares `kernel` with its
 * pin on `secureConnect` before it writes anything. It fails with the reason
 * the WebSocket or the handshake gave.
 */
export const dial = (url: string, context: SecureContext, protocol = CHANNEL_SUBPROTOCOL) =>
  Effect.tryPromise({
    try: async () => {
      const ws = new WebSocket(url, protocol);
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await once(ws, "open");
      const tls = Tls.clientSocket(createWebSocketStream(ws), context);
      ws.on("close", () => tls.destroy());
      tls.on("error", () => ws.terminate());
      tls.on("close", () => ws.terminate());
      await Promise.race([
        once(tls, "secureConnect"),
        closed.then(() => {
          throw new Error("The connection closed before the handshake was done.");
        }),
      ]);
      return {
        ws,
        tls,
        closed,
        kernel: Tls.peerKey(tls),
        binding: Tls.binding(tls),
        send: (text: string) => Effect.sync(() => void tls.write(text)),
        reply: readLine(tls, OPENING_LIMIT),
      };
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
