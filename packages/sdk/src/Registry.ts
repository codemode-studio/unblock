import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type {
  Contribution,
  ContributionRefused,
  ExtensionPoint,
  Listed,
} from "./ExtensionPoint.ts";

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
     * to a point it defines, its own to any other, and none to the kernel's.
     */
    readonly contributions: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
    ) => Effect.Effect<ReadonlyArray<Contribution<Descriptor, Implementation>>>;
  }
>()("ade/sdk/Registry") {}
