import { ExtensionPoint } from "@unblock/sdk";

import type { Host } from "./host.ts";

export type * from "./host.ts";
export * as ServeSim from "./serve-sim.ts";

export interface Descriptor {
  /** What its devices are called together, such as "Android Emulators". */
  readonly title: string;
  /** The platform it brings to the machine it runs on. A pool has its devices elsewhere. */
  readonly platform?: "android" | "ios";
}

/**
 * Who has devices to offer. Each device's `id` is its own among all of them. Whoever contributes a
 * host closes it, which ends the screens it opened.
 */
export const point = ExtensionPoint.make<Descriptor, Host>("device/sources");
