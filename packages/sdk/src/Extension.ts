import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import type { Calls } from "./Calls.ts";
import type { Credentials } from "./Credentials.ts";
import type { DataDirectory } from "./DataDirectory.ts";
import type { ExtensionContext } from "./ExtensionContext.ts";
import type { KernelHome } from "./KernelHome.ts";
import type { Extensions } from "./Extensions.ts";
import type { Links, Machine } from "./Machine.ts";
import type { Registry } from "./Registry.ts";
import type { Settings } from "./Setting.ts";
import type { Storage } from "./Store.ts";

const TypeId = "~unblock/sdk/Extension";

/**
 * What the kernel gives every extension's `activate`. Files, paths and
 * processes are Effect's own services, so an extension needs no Node import.
 */
export type Services =
  | Scope.Scope
  | ExtensionContext
  | DataDirectory
  | KernelHome
  | Registry
  | Storage
  | Settings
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
