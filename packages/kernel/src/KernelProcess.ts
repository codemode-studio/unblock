import type { KernelInfo } from "@unblock/contracts/kernel";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * The process the kernel runs in, as the host that started it sees it: what
 * `kernel.status` reports, and how to end it in order, unloading every
 * extension through its scope as a stop signal does.
 */
export class KernelProcess extends Context.Service<
  KernelProcess,
  {
    readonly info: Effect.Effect<KernelInfo>;
    readonly stop: Effect.Effect<void>;
  }
>()("unblock/kernel/KernelProcess") {}
