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

export class StopRefused extends Schema.TaggedError<StopRefused>()("StopRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}
