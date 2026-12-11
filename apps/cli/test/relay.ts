import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";

import { CHANNEL_SUBPROTOCOL } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import { createWebSocketStream, WebSocket, WebSocketServer } from "ws";

import * as Tls from "../src/channel/tls.ts";
import type { KeyPair } from "../src/identity.ts";

/** What a relay saw go each way, one entry per WebSocket message. */
export interface Recorded {
  readonly toKernel: Array<Buffer>;
  readonly toDevice: Array<Buffer>;
}

/**
 * A WebSocket server in the middle of devices and the kernel at `target`.
 * Each device connection gets its own connection to the kernel, and `carry`
 * joins the two. Its URL stands in for the kernel's, which `target` may
 * name anew for each connection.
 */
export const relay = async (
  target: string | (() => string),
  carry: (device: WebSocket, kernel: WebSocket) => void | Promise<void>,
) => {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: false,
    handleProtocols: () => CHANNEL_SUBPROTOCOL,
  });
  await once(server, "listening");
  const sockets = new Set<WebSocket>();
  server.on("connection", (device) => {
    const kernel = new WebSocket(
      typeof target === "string" ? target : target(),
      CHANNEL_SUBPROTOCOL,
    );
    for (const socket of [device, kernel]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        device.terminate();
        kernel.terminate();
      });
    }
    void carry(device, kernel);
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

/**
 * Passes every message on unread, recording it; `tamper` may change a
 * message on its way to the kernel.
 */
export const forwarding = async (
  target: string,
  tamper: (message: Buffer) => Buffer = (message) => message,
) => {
  const recorded: Recorded = { toKernel: [], toDevice: [] };
  const opened = await relay(target, (device, kernel) => {
    const early: Array<Buffer> = [];
    device.on("message", (data: Buffer) => {
      const message = tamper(Buffer.from(data));
      recorded.toKernel.push(message);
      if (kernel.readyState === WebSocket.OPEN) kernel.send(message);
      else early.push(message);
    });
    kernel.once("open", () => {
      for (const message of early.splice(0)) kernel.send(message);
    });
    kernel.on("message", (data: Buffer) => {
      recorded.toDevice.push(Buffer.from(data));
      device.send(data);
    });
  });
  return { ...opened, recorded };
};

/**
 * Ends TLS on both sides with its own `key`, and passes the plaintext
 * between them, as someone in the middle who wants to read it would. It
 * keeps the plaintext each device sent it.
 */
export const terminating = async (target: string, key: KeyPair) => {
  const context = Effect.runSync(Tls.secureContext(key));
  const fromDevice: Array<Buffer> = [];
  const opened = await relay(target, async (device, kernel) => {
    const toDevice = Tls.serverSocket(createWebSocketStream(device), context);
    toDevice.on("error", () => device.terminate());
    toDevice.on("data", (chunk: Buffer) => fromDevice.push(chunk));
    await once(kernel, "open");
    const toKernel: TLSSocket = Tls.clientSocket(createWebSocketStream(kernel), context);
    toKernel.on("error", () => kernel.terminate());
    toDevice.pipe(toKernel);
    toKernel.pipe(toDevice);
  });
  return { ...opened, fromDevice };
};
