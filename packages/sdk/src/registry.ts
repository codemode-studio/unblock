import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  Contribution,
  ContributionRefused,
  ExtensionPoint,
  Listed,
} from "./extension-point.ts";

export class Registry extends Context.Service<
  Registry,
  {
    readonly contribute: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
      contribution: Contribution<Descriptor, Implementation>,
    ) => Effect.Effect<void, ContributionRefused, Scope.Scope>;
    /** Who contributed what to a point, without the implementations. */
    readonly descriptors: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
    ) => Effect.Effect<ReadonlyArray<Listed<Descriptor>>>;
    /**
     * The contributions whose implementations the reader may call: every one
     * to a point it defines, its own to any other, the one a point's owner
     * offered on it, and none to the kernel's.
     */
    readonly contributions: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
    ) => Effect.Effect<ReadonlyArray<Contribution<Descriptor, Implementation>>>;
    /** What `contributions` returns now, then again each time the point gains or loses one. */
    readonly watch: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
    ) => Stream.Stream<ReadonlyArray<Contribution<Descriptor, Implementation>>>;
  }
>()("unblock/sdk/Registry") {}
