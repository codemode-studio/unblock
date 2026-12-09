import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { Contribution, ExtensionPoint } from "./ExtensionPoint.ts";

export class Registry extends Context.Service<
  Registry,
  {
    readonly contribute: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
      contribution: Contribution<Descriptor, Implementation>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly contributions: <Descriptor, Implementation>(
      point: ExtensionPoint<Descriptor, Implementation>,
    ) => Effect.Effect<ReadonlyArray<Contribution<Descriptor, Implementation>>>;
  }
>()("ade/sdk/Registry") {}
