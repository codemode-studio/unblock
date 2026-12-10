import * as NodeCrypto from "node:crypto";
import type { SecureContext, TLSSocket } from "node:tls";

import * as KernelClient from "@ade/client";
import {
  CHANNEL_SUBPROTOCOL,
  codeFingerprint,
  type KeyId,
  MachineId,
  type Open,
  OPENING_LIMIT,
  type PairingPhrase,
  phraseOf,
  Reply,
} from "@ade/contracts/machine";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { createWebSocketStream, WebSocket } from "ws";

import { readLine } from "./channel/lines.ts";
import * as Tls from "./channel/tls.ts";
import type { KeyPair } from "./identity.ts";

/** What the kernel's key must be: the one pinned when this device paired, or the one a code names. */
export type Pin =
  | { readonly _tag: "Key"; readonly id: KeyId }
  | { readonly _tag: "Code"; readonly fingerprint: string }
  | { readonly _tag: "Phrase" };

export class CantReach extends Schema.TaggedError<CantReach>()("CantReach", {
  url: Schema.String,
}) {
  override get message() {
    return `Can't reach ${this.url}.`;
  }
}

export class WrongMachine extends Schema.TaggedError<WrongMachine>()("WrongMachine", {
  url: Schema.String,
  key: Schema.String,
  expected: Schema.String,
}) {
  override get message() {
    return `The machine at ${this.url} is not the one you paired with (key ${this.key}, expected ${this.expected}). Someone may be in the middle, or it was reinstalled.`;
  }
}

export class KeyExchangeRefused extends Schema.TaggedError<KeyExchangeRefused>()(
  "KeyExchangeRefused",
  {},
) {
  override get message() {
    return "The machine refused the key exchange; one side needs updating.";
  }
}

export class ConnectionLost extends Schema.TaggedError<ConnectionLost>()("ConnectionLost", {
  url: Schema.String,
}) {
  override get message() {
    return `The connection to ${this.url} closed before the machine answered.`;
  }
}

export class RemoteRefused extends Schema.TaggedError<RemoteRefused>()("RemoteRefused", {
  reason: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const sha256 = (key: KeyId) =>
  NodeCrypto.createHash("sha256")
    .update(Buffer.from(key.slice("ed25519:".length), "base64url"))
    .digest();

const pinned = (pin: Pin, key: KeyId) => {
  switch (pin._tag) {
    case "Key":
      return key === pin.id ? undefined : pin.id;
    case "Code": {
      const fingerprint = codeFingerprint(sha256(key));
      return fingerprint === pin.fingerprint ? undefined : `the code's ${pin.fingerprint}`;
    }
    case "Phrase":
      return undefined;
  }
};

/**
 * A WebSocket to `url` with TLS inside, whose kernel key matched `pin` before
 * this side wrote anything. Closing the scope closes both.
 */
const secure = (url: string, context: SecureContext, pin: Pin) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly tls: TLSSocket; readonly kernel: KeyId; readonly ws: WebSocket },
      CantReach | WrongMachine | KeyExchangeRefused
    >((resume) => {
      const ws = new WebSocket(url, CHANNEL_SUBPROTOCOL);
      let tls: TLSSocket | undefined;
      let alert = false;
      let settled = false;
      const settle = (
        effect: Effect.Effect<never, CantReach | WrongMachine | KeyExchangeRefused>,
      ) => {
        if (settled) return;
        settled = true;
        tls?.destroy();
        ws.terminate();
        resume(effect);
      };
      ws.on("error", () => undefined);
      ws.once("close", () =>
        settle(Effect.fail(alert ? new KeyExchangeRefused() : new CantReach({ url }))),
      );
      ws.once("open", () => {
        const channel = Tls.clientSocket(createWebSocketStream(ws), context);
        tls = channel;
        channel.on("error", (error: Error & { code?: string }) => {
          if (error.code?.startsWith("ERR_SSL") === true) alert = true;
          ws.terminate();
        });
        channel.on("close", () => ws.terminate());
        ws.on("close", () => channel.destroy());
        channel.once("secureConnect", () => {
          const kernel = Tls.peerKey(channel);
          if (kernel === undefined) {
            return settle(
              Effect.fail(
                new WrongMachine({ url, key: "not Ed25519", expected: "an Ed25519 key" }),
              ),
            );
          }
          const expected = pinned(pin, kernel);
          if (expected !== undefined) {
            return settle(Effect.fail(new WrongMachine({ url, key: kernel, expected })));
          }
          settled = true;
          resume(Effect.succeed({ tls: channel, kernel, ws }));
        });
      });
      return Effect.sync(() => {
        tls?.destroy();
        ws.terminate();
      });
    }),
    ({ tls, ws }) =>
      Effect.sync(() => {
        tls.destroy();
        ws.terminate();
      }),
  );

const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Reply));

export type Accepted = Extract<Reply, { readonly _tag: "Accepted" }>;

/**
 * Opens a channel to the kernel at `url`, sends `open` and waits for its
 * answer, calling `waiting` with this side's phrase while a person decides.
 * Gives the kernel's proven key, its answer and a client for its protocol,
 * all for as long as the scope stays open.
 */
export const connect = Effect.fnUntraced(function* (options: {
  readonly url: string;
  readonly key: KeyPair;
  readonly pin: Pin;
  readonly open: Open;
  readonly waiting?: (phrase: PairingPhrase) => Effect.Effect<void>;
}) {
  const { url } = options;
  const context = yield* Tls.secureContext(options.key);
  const { tls, kernel } = yield* secure(url, context, options.pin);
  const phrase = phraseOf(Tls.binding(tls));
  tls.write(`${JSON.stringify(options.open)}\n`);
  const lost = new ConnectionLost({ url });
  let accepted: Accepted | undefined;
  while (accepted === undefined) {
    const line = yield* readLine(tls, OPENING_LIMIT).pipe(Effect.mapError(() => lost));
    const reply = yield* decodeReply(line).pipe(Effect.mapError(() => lost));
    if (reply._tag === "Refused") {
      return yield* new RemoteRefused({ reason: reply.reason, detail: reply.message });
    }
    if (reply._tag === "Waiting") yield* options.waiting?.(phrase) ?? Effect.void;
    else accepted = reply;
  }
  const socket = yield* NodeSocket.fromDuplex(Effect.succeed(tls), { disableReconnects: true });
  const client = yield* Layer.build(
    KernelClient.layerSocket.pipe(Layer.provide(Layer.succeed(Socket.Socket, socket))),
  );
  return { kernel: Schema.decodeSync(MachineId)(kernel), accepted, client };
});
