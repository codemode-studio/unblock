import * as NodeCrypto from "node:crypto";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { duplexPair } from "node:stream";
import * as NodeTLS from "node:tls";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { certificate } from "../src/channel/certificate.ts";
import * as Tls from "../src/channel/tls.ts";
import * as Identity from "../src/identity.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

let home: string;
const keyAt = (name: string) =>
  Effect.runSync(Identity.load(NodePath.join(home, "identity", name)));

beforeEach(() => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "channel-"));
});

afterEach(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});

/** A kernel's end and a client's end of one TLS session over an in-memory pipe. */
const handshake = (server: NodeTLS.SecureContext, client: NodeTLS.SecureContext) => {
  const [kernelSide, clientSide] = duplexPair();
  return {
    kernel: Tls.serverSocket(kernelSide, server),
    client: Tls.clientSocket(clientSide, client),
  };
};

const classical = (key: Identity.KeyPair) =>
  NodeTLS.createSecureContext({
    key: key.privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: certificate(key),
    minVersion: "TLSv1.3",
    ecdhCurve: "X25519",
  });

describe("the channel's keys and TLS", () => {
  it("keeps one key per file that only this user can read, and refuses one others can", () => {
    const first = keyAt("kernel.key");
    const again = keyAt("kernel.key");
    const file = NodePath.join(home, "identity", "kernel.key");
    const modes = {
      file: NodeFS.statSync(file).mode & 0o777,
      folder: NodeFS.statSync(NodePath.dirname(file)).mode & 0o777,
    };
    NodeFS.chmodSync(file, 0o644);
    const refused = Effect.runSync(Effect.flip(Identity.load(file)));

    expect(again.id).toBe(first.id);
    expect(first.id).toMatch(/^ed25519:[A-Za-z0-9_-]{43}$/);
    expect(keyAt("client.key").id).not.toBe(first.id);
    expect(modes).toEqual({ file: 0o600, folder: 0o700 });
    expect(refused._tag).toBe("KeyUnsafe");
  });

  it("wraps the key in a certificate Node parses and that the key itself signed", () => {
    const key = keyAt("kernel.key");
    const parsed = new NodeCrypto.X509Certificate(certificate(key));

    expect(parsed.verify(key.publicKey)).toBe(true);
    expect(parsed.checkPrivateKey(key.privateKey)).toBe(true);
    expect(Identity.keyIdOf(parsed.publicKey)).toBe(key.id);
  });

  it("proves both keys with only the hybrid exchange, sends no server name, and gives both ends one phrase", async () => {
    const kernelKey = keyAt("kernel.key");
    const clientKey = keyAt("client.key");
    const { kernel, client } = handshake(
      Effect.runSync(Tls.secureContext(kernelKey)),
      Effect.runSync(Tls.secureContext(clientKey)),
    );
    await Promise.all([once(kernel, "secure"), once(client, "secureConnect")]);

    expect({
      kernelSees: Tls.peerKey(kernel),
      clientSees: Tls.peerKey(client),
      serverName: kernel.servername,
      sameBinding: Buffer.from(Tls.binding(kernel)).equals(Tls.binding(client)),
    }).toEqual({
      kernelSees: clientKey.id,
      clientSees: kernelKey.id,
      serverName: false,
      sameBinding: true,
    });
    kernel.destroy();
    client.destroy();
  });

  it("refuses a client that offers only X25519", async () => {
    const { kernel, client } = handshake(
      Effect.runSync(Tls.secureContext(keyAt("kernel.key"))),
      classical(keyAt("client.key")),
    );
    const [[kernelError], [clientError]] = await Promise.all([
      once(kernel, "error"),
      once(client, "error"),
    ]);

    expect(String(kernelError)).toContain("no suitable key share");
    expect(String(clientError)).toContain("handshake failure");
  });

  it("never offers a kernel X25519 alone", async () => {
    const { kernel, client } = handshake(
      classical(keyAt("kernel.key")),
      Effect.runSync(Tls.secureContext(keyAt("client.key"))),
    );
    const [[kernelError], [clientError]] = await Promise.all([
      once(kernel, "error"),
      once(client, "error"),
    ]);

    expect(String(kernelError)).toContain("no suitable key share");
    expect(String(clientError)).toContain("handshake failure");
  });
});
