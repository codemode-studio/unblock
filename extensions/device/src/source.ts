import * as NodePath from "node:path";

import { ExtensionPoint } from "@unblock/sdk";

import * as AgentTool from "./agent-tool.ts";
import * as Helpers from "./helpers.ts";
import type { Host } from "./host.ts";

export type { Remote } from "./agent-tool.ts";
export type * from "./host.ts";
export * as Pool from "./pool.ts";
export * as ServeEmu from "./serve-emu.ts";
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

/** What agents use a device elsewhere through, fetched into `folder` the first time one does. */
export const agentTool = (folder: string) =>
  AgentTool.make(
    NodePath.join(folder, "agent-tool"),
    Helpers.make(NodePath.join(folder, "helpers")).agentDevice,
  );
