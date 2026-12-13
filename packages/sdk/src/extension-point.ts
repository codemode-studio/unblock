import type { ExtensionId } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ExtensionContext } from "./extension-context.ts";
import { Registry } from "./registry.ts";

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
  /** Made with `offer`: every extension may call it. */
  readonly offered?: boolean;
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

/**
 * Contributes to a point this extension defines, and lets every extension
 * call it: how an extension offers a service that only it can supply, such
 * as git's rule for which folders a caller may name.
 */
export const offer = Effect.fnUntraced(function* <Descriptor, Implementation>(
  point: ExtensionPoint<Descriptor, Implementation>,
  contribution: { readonly descriptor: Descriptor; readonly implementation: Implementation },
) {
  const { id } = yield* ExtensionContext;
  const registry = yield* Registry;
  yield* registry.contribute(point, { extensionId: id, ...contribution, offered: true });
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

/**
 * The contributions to a point that this extension may call, now and after
 * each change, so it can follow extensions as they load and unload.
 */
export const watch = <Descriptor, Implementation>(
  point: ExtensionPoint<Descriptor, Implementation>,
) => Stream.unwrap(Registry.useSync((registry) => registry.watch(point)));
