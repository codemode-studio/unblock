import * as NodeCrypto from "node:crypto";
import type { Duplex } from "node:stream";
import * as NodeTLS from "node:tls";

import { CODE_BYTES, CODE_LABEL, PHRASE_BYTES, PHRASE_LABEL } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { keyIdOf, type KeyPair } from "../identity.ts";
import { certificate } from "./certificate.ts";

/** The only key exchange either side offers or accepts. */
export const GROUP = "X25519MLKEM768";

export class CryptoUnavailable extends Schema.TaggedError<CryptoUnavailable>()(
  "CryptoUnavailable",
  { detail: Schema.String },
) {
  override get message() {
    return "This Node's OpenSSL lacks the post-quantum key exchange; use Node 22.20 or newer.";
  }
}

/**
 * TLS 1.3 only, with the hybrid key exchange only, `key` as this side's
 * certificate, and no session tickets.
 */
export const secureContext = (key: KeyPair) =>
  Effect.try({
    try: () =>
      NodeTLS.createSecureContext({
        key: key.privateKey.export({ type: "pkcs8", format: "pem" }),
        cert: certificate(key),
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ecdhCurve: GROUP,
        sessionIdContext: "unblock",
        secureOptions: NodeCrypto.constants.SSL_OP_NO_TICKET,
      }),
    catch: (error) =>
      new CryptoUnavailable({ detail: error instanceof Error ? error.message : String(error) }),
  });

/**
 * The kernel's end of a channel. It asks for the client's certificate but
 * cannot refuse an unknown key inside the handshake, so whoever reads
 * `peerKey` after `secure` decides.
 */
export const serverSocket = (stream: Duplex, context: NodeTLS.SecureContext) =>
  new NodeTLS.TLSSocket(stream, {
    isServer: true,
    secureContext: context,
    requestCert: true,
    rejectUnauthorized: false,
  });

/**
 * A client's end of a channel. It accepts any certificate, so the caller must
 * compare `peerKey` with its pin on `secureConnect` before writing anything.
 * It sends no server name and never resumes a session.
 */
export const clientSocket = (stream: Duplex, context: NodeTLS.SecureContext) =>
  NodeTLS.connect({
    socket: stream,
    secureContext: context,
    rejectUnauthorized: false,
    checkServerIdentity: () => undefined,
    servername: "",
  });

/** The key the peer proved it holds in the handshake, or undefined when it is not Ed25519. */
export const peerKey = (socket: NodeTLS.TLSSocket) => {
  const peer = socket.getPeerX509Certificate();
  return peer === undefined ? undefined : keyIdOf(peer.publicKey);
};

/** What both ends of one session derive the pairing phrase from, and a relay cannot steer. */
export const binding = (socket: NodeTLS.TLSSocket) =>
  new Uint8Array(socket.exportKeyingMaterial(PHRASE_BYTES, PHRASE_LABEL, Buffer.alloc(0)));

/** What a short code's proof is bound to, together with both keys. */
export const session = (socket: NodeTLS.TLSSocket) =>
  new Uint8Array(socket.exportKeyingMaterial(CODE_BYTES, CODE_LABEL, Buffer.alloc(0)));
