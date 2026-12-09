import type { ExtensionId } from "@ade/contracts/extension";
import * as Effect from "effect/Effect";

import { ExtensionContext } from "./ExtensionContext.ts";
import { Registry } from "./Registry.ts";

export interface ExtensionPoint<Descriptor, Implementation> {
  readonly id: string;
  readonly "~types"?: { readonly descriptor: Descriptor; readonly implementation: Implementation };
}

export interface Contribution<Descriptor, Implementation> {
  readonly extensionId: ExtensionId;
  readonly descriptor: Descriptor;
  readonly implementation: Implementation;
}

export const make = <Descriptor, Implementation>(
  id: string,
): ExtensionPoint<Descriptor, Implementation> => ({ id });

export const contribute = Effect.fnUntraced(function* <Descriptor, Implementation>(
  point: ExtensionPoint<Descriptor, Implementation>,
  contribution: { readonly descriptor: Descriptor; readonly implementation: Implementation },
) {
  const { id } = yield* ExtensionContext;
  const registry = yield* Registry;
  yield* registry.contribute(point, { extensionId: id, ...contribution });
});

export const contributions = Effect.fnUntraced(function* <Descriptor, Implementation>(
  point: ExtensionPoint<Descriptor, Implementation>,
) {
  const registry = yield* Registry;
  return yield* registry.contributions(point);
});
