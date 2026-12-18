import * as Schema from "effect/Schema";

import { AccessLevel, Caller, CallerKind } from "./caller.ts";
import { DeviceId, MachineId } from "./key.ts";
import { DeviceKind } from "./machine.ts";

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

/** The protocol this kernel speaks. A client sends its own in `kernel.hello`. */
export const PROTOCOL_VERSION = 1;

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
    return this.limit === "waiting"
      ? `This connection already has ${this.count} commands waiting to run. Wait for some to finish, then send again.`
      : this.limit === "streams"
        ? `This connection already has ${this.count} streams open. Close one before opening another.`
        : `The kernel is starting and already holds ${this.count} calls waiting for it. Send again once it has started.`;
  }
}

/** The kernel stopped before it finished starting, while this call waited for it; nothing was run. */
export class KernelStopping extends Schema.TaggedError<KernelStopping>()("KernelStopping", {}) {
  override get message() {
    return "The kernel stopped before it finished starting, so nothing was run. Start it again with `un serve`.";
  }
}

export class StopRefused extends Schema.TaggedError<StopRefused>()("StopRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** The variable a thread's agent process gets its credential in, which `un` presents to the kernel. */
export const THREAD_CREDENTIAL_ENV = "UNBLOCK_THREAD_CREDENTIAL";

/** The variable that names the socket of the kernel that issued the thread's credential; `un` presents the credential only there. */
export const THREAD_SOCKET_ENV = "UNBLOCK_THREAD_SOCKET";

/** The variable that names the canonical home of the kernel that issued the thread's credential. */
export const THREAD_HOME_ENV = "UNBLOCK_THREAD_HOME";

/** The request header that carries a thread's credential on the kernel's socket. */
export const CREDENTIAL_HEADER = "unblock-credential";

/** A request presented a credential this kernel doesn't know or no longer accepts; nothing ran. */
export class CredentialInvalid extends Schema.TaggedError<CredentialInvalid>()(
  "CredentialInvalid",
  {},
) {
  override get message() {
    return "This shell belongs to a thread whose credential is no longer valid here: its agent session ended, or the thread is gone. Nothing was run.";
  }
}
