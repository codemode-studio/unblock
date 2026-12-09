import type { ExtensionId } from "@ade/contracts/extension";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ExtensionContext } from "./ExtensionContext.ts";
import { Registry } from "./Registry.ts";

export interface ExtensionPoint<Descriptor, Implementation> {
  readonly id: string;
  readonly "~types"?: { readonly descriptor: Descriptor; readonly implementation: Implementation };
}

export interface Listed<Descriptor> {
  readonly extensionId: ExtensionId;
  readonly descriptor: Descriptor;
}

export interface Contribution<Descriptor, Implementation> extends Listed<Descriptor> {
  readonly implementation: Implementation;
}

export class ContributionRefused extends Schema.TaggedError<ContributionRefused>()(
  "ContributionRefused",
  { point: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `The kernel refused a contribution to ${this.point}: ${this.reason}`;
  }
}

/** A point's id is `<extension id>/<name>`, naming the extension that defines it. */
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

export const descriptors = Effect.fnUntraced(function* <Descriptor, Implementation>(
  point: ExtensionPoint<Descriptor, Implementation>,
) {
  const registry = yield* Registry;
  return yield* registry.descriptors(point);
});

export const contributions = Effect.fnUntraced(function* <Descriptor, Implementation>(
  point: ExtensionPoint<Descriptor, Implementation>,
) {
  const registry = yield* Registry;
  return yield* registry.contributions(point);
});
