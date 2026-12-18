import * as Schema from "effect/Schema";

import { AccessLevel, Caller, CallerKind } from "./caller.ts";
import { DeviceId, MachineId } from "./key.ts";
import { DeviceKind } from "./machine.ts";
import { invokeFailures } from "./wire.ts";

/** What `kernel.status` says about the process that runs the kernel. */
export const KernelInfo = Schema.Struct({
  version: Schema.String,
  mcp: Schema.optionalKey(
    Schema.Struct({
      version: Schema.String,
      protocols: Schema.Array(Schema.String),
      listening: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  pid: Schema.Int,
  /** When the kernel started, in milliseconds since the epoch. */
  startedAt: Schema.Int,
  testKernel: Schema.optionalKey(Schema.Boolean),
});
export type KernelInfo = typeof KernelInfo.Type;

export {
  CREDENTIAL_HEADER,
  PROTOCOL_VERSION,
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "./wire.ts";

export const ClientHello = Schema.Struct({
  protocol: Schema.Int,
  caller: Schema.optional(Caller),
});
export type ClientHello = typeof ClientHello.Type;

/** Who a connection acts as after the kernel's own rules, and nothing about where it runs. */
export const CallerSummary = Schema.Struct({
  who: CallerKind,
  level: AccessLevel,
  device: Schema.optional(Schema.Struct({ id: DeviceId, kind: DeviceKind })),
  /** Work that came through a link below full access: it reaches only what accepts links. */
  fenced: Schema.Boolean,
});
export type CallerSummary = typeof CallerSummary.Type;

/** How far a starting kernel is: `loaded` of the `extensions` it found at start have loaded or failed. */
export const KernelStarting = Schema.Struct({ extensions: Schema.Int, loaded: Schema.Int });
export type KernelStarting = typeof KernelStarting.Type;

export const KernelHello = Schema.Struct({
  protocol: Schema.Int,
  version: Schema.String,
  machine: Schema.Struct({ id: MachineId, name: Schema.optional(Schema.String) }),
  caller: CallerSummary,
  testKernel: Schema.optionalKey(Schema.Boolean),
  /** Present only while the kernel is starting; commands and streams wait until it has started. */
  starting: Schema.optional(KernelStarting),
});
export type KernelHello = typeof KernelHello.Type;

/** The client and the kernel speak different protocols; nothing else was answered. */
export class ProtocolUnsupported extends Schema.TaggedError<ProtocolUnsupported>()(
  "ProtocolUnsupported",
  { kernel: Schema.Int, client: Schema.Int },
) {
  override get message() {
    return this.client < this.kernel
      ? `This client speaks protocol ${this.client} and the kernel ${this.kernel}. Update the client.`
      : `This client speaks protocol ${this.client} and the kernel only ${this.kernel}. Update Unblock on the kernel's machine.`;
  }
}

export const KernelStop = Schema.Struct({ caller: Schema.optional(Caller) });
export type KernelStop = typeof KernelStop.Type;

/** A connection, or every connection together while the kernel starts, asked for more than it may have at once; nothing was run or opened. */
export class ConnectionBusy extends Schema.TaggedError<ConnectionBusy>()("ConnectionBusy", {
  limit: Schema.Literals(["waiting", "streams", "starting"]),
  count: Schema.Int,
}) {
  override get message() {
    return invokeFailures.ConnectionBusy(this);
  }
}

/** The kernel stopped before it finished starting, while this call waited for it; nothing was run. */
export class KernelStopping extends Schema.TaggedError<KernelStopping>()("KernelStopping", {}) {
  override get message() {
    return invokeFailures.KernelStopping();
  }
}

export class StopRefused extends Schema.TaggedError<StopRefused>()("StopRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** A request presented a credential this kernel doesn't know or no longer accepts; nothing ran. */
export class CredentialInvalid extends Schema.TaggedError<CredentialInvalid>()(
  "CredentialInvalid",
  {},
) {
  override get message() {
    return invokeFailures.CredentialInvalid();
  }
}
