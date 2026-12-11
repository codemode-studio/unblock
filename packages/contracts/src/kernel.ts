import * as Schema from "effect/Schema";

import { Caller } from "./caller.ts";

/** What `kernel.status` says about the process that runs the kernel. */
export const KernelInfo = Schema.Struct({
  version: Schema.String,
  pid: Schema.Int,
  /** When the kernel started, in milliseconds since the epoch. */
  startedAt: Schema.Int,
});
export type KernelInfo = typeof KernelInfo.Type;

export const KernelStop = Schema.Struct({ caller: Schema.optional(Caller) });
export type KernelStop = typeof KernelStop.Type;

/** One remote connection asked for more than it may have at once; nothing was run or opened. */
export class ConnectionBusy extends Schema.TaggedError<ConnectionBusy>()("ConnectionBusy", {
  limit: Schema.Literals(["waiting", "streams"]),
  count: Schema.Int,
}) {
  override get message() {
    return this.limit === "waiting"
      ? `This connection already has ${this.count} commands waiting to run. Wait for some to finish, then send again.`
      : `This connection already has ${this.count} streams open. Close one before opening another.`;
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
