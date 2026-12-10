import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { KeyId } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An Ed25519 key pair, and the id its public key gives. */
export interface KeyPair {
  readonly id: KeyId;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicKey: NodeCrypto.KeyObject;
}

export class KeyUnsafe extends Schema.TaggedError<KeyUnsafe>()("KeyUnsafe", {
  path: Schema.String,
  problem: Schema.String,
}) {
  override get message() {
    return `${this.path} ${this.problem}, so it cannot hold a private key. Make it this user's own with mode 600 (700 for a folder), or remove it to make a new key.`;
  }
}

export class KeyUnreadable extends Schema.TaggedError<KeyUnreadable>()("KeyUnreadable", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `Cannot use the private key at ${this.path}: ${this.reason}`;
  }
}

/** The id of an Ed25519 public key, or undefined for any other kind of key. */
export const keyIdOf = (publicKey: NodeCrypto.KeyObject): KeyId | undefined => {
  if (publicKey.asymmetricKeyType !== "ed25519") return undefined;
  return `ed25519:${publicKey.export({ format: "jwk" }).x}`;
};

/** Why a file or folder can't hold a secret: not that kind, another user's, or reachable by others. */
export const problemWith = (info: NodeFS.Stats, kind: "file" | "folder") => {
  const isKind = kind === "file" ? info.isFile() : info.isDirectory();
  if (!isKind) return `is not a ${kind}`;
  if (info.uid !== process.getuid?.()) return "belongs to another user";
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0)
    return `can be reached by other users (its mode is ${mode.toString(8)})`;
  return undefined;
};

const checked = (path: string, kind: "file" | "folder") => {
  const problem = problemWith(NodeFS.lstatSync(path), kind);
  if (problem !== undefined) throw new KeyUnsafe({ path, problem });
};

const isCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;

/** Links a new key into place, so a start racing this one keeps whichever key landed first. */
const create = (path: string) => {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const temporary = `${path}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
  NodeFS.writeFileSync(temporary, pem, { mode: 0o600, flag: "wx" });
  try {
    NodeFS.linkSync(temporary, path);
  } catch (error) {
    if (!isCode(error, "EEXIST")) throw error;
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
};

const read = (path: string): KeyPair => {
  checked(path, "file");
  const privateKey = NodeCrypto.createPrivateKey(NodeFS.readFileSync(path));
  const publicKey = NodeCrypto.createPublicKey(privateKey);
  const id = keyIdOf(publicKey);
  if (id === undefined) throw new KeyUnreadable({ path, reason: "it is not an Ed25519 key." });
  return { id, privateKey, publicKey };
};

/**
 * Reads the Ed25519 key at `path`, making it first when there is none. The
 * file is 0600 in a 0700 folder, and one that others can reach is refused.
 */
export const load = (path: string) =>
  Effect.try({
    try: () => {
      const folder = NodePath.dirname(path);
      NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
      checked(folder, "folder");
      try {
        return read(path);
      } catch (error) {
        if (!isCode(error, "ENOENT")) throw error;
      }
      create(path);
      return read(path);
    },
    catch: (error) =>
      error instanceof KeyUnsafe || error instanceof KeyUnreadable
        ? error
        : new KeyUnreadable({
            path,
            reason: error instanceof Error ? error.message : String(error),
          }),
  });
