import { once } from "node:events";
import type { AddressInfo } from "node:net";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { LinkState } from "@unblock/contracts/link";
import {
  CHANNEL_SUBPROTOCOL,
  type DeviceState,
  type ShortCode,
  type ShortCodeState,
} from "@unblock/contracts/machine";
import type * as CodeExchange from "@unblock/kernel/code-exchange";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { createWebSocketStream, WebSocketServer } from "ws";

import * as Tls from "../src/channel/tls.ts";
import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { invoke, listenOn, newHome, startKernel, status } from "./machines-kernel.ts";

export type Kernel = Awaited<ReturnType<typeof startKernel>>;

export const newKey = () =>
  Effect.runSync(Identity.load(NodePath.join(newHome("key"), "k", "client.key")));

/** A kernel that listens, on loopback unless `host` says otherwise. */
export const listening = async (name: string, host = "127.0.0.1") => {
  const kernel = await startKernel(name);
  await kernel.run(
    host === "127.0.0.1"
      ? listenOn(0)
      : invoke("settings.set", { id: "machines.listen", value: { enabled: true, host, port: 0 } }),
  );
  const { listen } = await kernel.run(status);
  if (listen._tag !== "Listening") throw new Error(`${name} isn't listening.`);
  return { ...kernel, url: listen.url };
};

export const share = (kernel: Kernel, level = "auto-accept-edits") =>
  kernel.run(invoke("machines.pair", { level })) as Promise<{
    readonly shortCode: ShortCode;
    readonly code: string;
    readonly link: string;
    readonly invitationId: string;
  }>;

export const codeState = (kernel: Kernel) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const [first] = yield* Stream.runCollect(
        Stream.take(client["stream.subscribe"]({ id: "machines.shortCode", input: {} }), 1),
      );
      const { code } = first!.item as { readonly code?: ShortCodeState };
      return code && `${code.status}, ${code.wrongTries} wrong`;
    }),
  );

export const devicesOf = async (kernel: Kernel) => {
  const { devices } = (await kernel.run(invoke("machines.devices"))) as {
    readonly devices: ReadonlyArray<DeviceState>;
  };
  return devices.map(({ name, kind, level }) => `${name}: ${kind} at ${level}`);
};

export const link = (kernel: Kernel, url: string, code: string, name?: string) =>
  kernel
    .run(
      invoke("machines.link", {
        candidates: [{ url, route: "given" }],
        code,
        ...(name === undefined ? {} : { name }),
      }),
    )
    .then(
      (output) => (output as { readonly link: LinkState }).link.level as string,
      (error: { readonly reason?: string }) => error.reason ?? String(error),
    );

/** Types `code` at `url` as a new device, and says how it went. */
export const typeAt = (url: string, code: ShortCode, key = newKey()) =>
  Effect.runPromise(
    Remote.connect({
      url,
      key,
      pin: { _tag: "Proof" },
      open: { _tag: "ByCode", code, name: "visitor", kind: "client" },
    }).pipe(
      Effect.match({
        onSuccess: ({ accepted }) => accepted.level as string,
        onFailure: (error) => error.message,
      }),
      Effect.scoped,
    ),
  );

export const other = (code: ShortCode) =>
  `${code.startsWith("2") ? "3" : "2"}${code.slice(1)}` as ShortCode;

export const NOT_OPEN = "That machine has no code open now. Open Share there for a new one.";
export const WRONG = "That code doesn't match. Check it on the other machine and type it again.";

/** A machine that isn't Unblock's kernel: it ends TLS with its own key and answers as `say` does. */
export const hostile = async (
  say: (line: string, session: CodeExchange.Session) => Promise<object>,
) => {
  const key = newKey();
  const context = Effect.runSync(Tls.secureContext(key));
  const heard: Array<string> = [];
  const server = new WebSocketServer({
    host: "0.0.0.0",
    port: 0,
    handleProtocols: () => CHANNEL_SUBPROTOCOL,
  });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.on("error", () => undefined);
    const tls = Tls.serverSocket(createWebSocketStream(socket), context);
    tls.on("error", () => socket.terminate());
    tls.on("data", (chunk: Buffer) => {
      const line = chunk.toString();
      heard.push(line);
      const session = { client: Tls.peerKey(tls)!, server: key.id, exporter: Tls.session(tls) };
      void say(line, session).then((reply) => tls.write(`${JSON.stringify(reply)}\n`));
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `ws://127.0.0.1:${port}/ws`,
    heard,
    close: () => {
      for (const client of server.clients) client.terminate();
      server.close();
    },
  };
};
