import * as Schema from "effect/Schema";

/** An Ed25519 public key: its 32 raw bytes in base64url after a prefix naming the algorithm. */
export const KeyId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^ed25519:[A-Za-z0-9_-]{43}$/)),
);
export type KeyId = typeof KeyId.Type;

/** A machine, named by its kernel's key. */
export const MachineId = KeyId.pipe(Schema.brand("MachineId"));
export type MachineId = typeof MachineId.Type;

/** A paired device, named by the key its TLS handshake proved, never one named in a message. */
export const DeviceId = KeyId.pipe(Schema.brand("DeviceId"));
export type DeviceId = typeof DeviceId.Type;
