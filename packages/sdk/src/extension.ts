import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import type { Calls } from "./calls.ts";
import type { Credentials } from "./credentials.ts";
import type { DataDirectory } from "./data-directory.ts";
import type { ExtensionContext } from "./extension-context.ts";
import type { KernelHome } from "./kernel-home.ts";
import type { Extensions } from "./extensions.ts";
import type { Links, Machine } from "./machine.ts";
import type { Registry } from "./registry.ts";
import type { Secrets } from "./secrets.ts";
import type { Settings } from "./setting.ts";
import type { Storage } from "./store.ts";

const TypeId = "~unblock/sdk/Extension";

/**
 * What the kernel gives every extension's `activate`. Files, paths and
 * processes are Effect's own services, so an extension needs no Node import.
 *
 * A process started through `ChildProcessSpawner` is killed, its whole group
 * with it, two seconds after it is asked to stop, unless its command sets
 * `forceKillAfter`: a longer grace is that option with a longer time, and
 * `Duration.infinity` waits for it with no limit.
 */
export type Services =
  | Scope.Scope
  | ExtensionContext
  | DataDirectory
  | KernelHome
  | Registry
  | Storage
  | Settings
  | Secrets
  | Credentials
  | Machine
  | Links
  | Calls
  | Extensions
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

export interface Extension {
  readonly [TypeId]: typeof TypeId;
  readonly activate: Effect.Effect<void, unknown, Services>;
}

export const make = (options: { readonly activate: Extension["activate"] }): Extension => ({
  [TypeId]: TypeId,
  activate: options.activate,
});

export const isExtension = (value: unknown): value is Extension =>
  typeof value === "object" && value !== null && TypeId in value;
