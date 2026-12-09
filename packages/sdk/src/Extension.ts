import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { ExtensionContext } from "./ExtensionContext.ts";
import type { Registry } from "./Registry.ts";

const TypeId = "~ade/sdk/Extension";

export interface Extension {
  readonly [TypeId]: typeof TypeId;
  readonly activate: Effect.Effect<void, unknown, Scope.Scope | ExtensionContext | Registry>;
}

export const make = (options: { readonly activate: Extension["activate"] }): Extension => ({
  [TypeId]: TypeId,
  activate: options.activate,
});

export const isExtension = (value: unknown): value is Extension =>
  typeof value === "object" && value !== null && TypeId in value;
