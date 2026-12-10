import * as NodeCrypto from "node:crypto";

const lengthOf = (length: number) =>
  length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];

const node = (tag: number, ...contents: ReadonlyArray<Uint8Array>) => {
  const body = Buffer.concat(contents);
  return Buffer.concat([Buffer.from([tag, ...lengthOf(body.length)]), body]);
};

const sequence = (...contents: ReadonlyArray<Uint8Array>) => node(0x30, ...contents);
const ascii = (text: string) => Buffer.from(text, "ascii");

const SHA256_WITH_RSA = sequence(
  Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
  Buffer.from([0x05, 0x00]),
);
const ECDSA_WITH_SHA256 = sequence(
  Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]),
);
const NAME = sequence(
  node(0x31, sequence(Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), node(0x0c, ascii("unblock")))),
);
const VALIDITY = sequence(node(0x17, ascii("250101000000Z")), node(0x18, ascii("99991231235959Z")));
const VERSION_3 = node(0xa0, Buffer.from([0x02, 0x01, 0x02]));

/**
 * A self-signed certificate and its key in PEM, for an RSA or ECDSA P-256 key
 * pair, built the way `certificate` builds an Ed25519 one: a client that
 * presents it holds a key the channel does not take.
 */
export const foreignIdentity = (kind: "rsa" | "p-256") => {
  const { privateKey, publicKey } =
    kind === "rsa"
      ? NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
      : NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const algorithm = kind === "rsa" ? SHA256_WITH_RSA : ECDSA_WITH_SHA256;
  const spki = publicKey.export({ type: "spki", format: "der" });
  const serial = NodeCrypto.randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const tbs = sequence(VERSION_3, node(0x02, serial), algorithm, NAME, VALIDITY, NAME, spki);
  const signature = NodeCrypto.sign("sha256", tbs, privateKey);
  const der = sequence(tbs, algorithm, node(0x03, Buffer.from([0]), signature));
  const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
  };
};
