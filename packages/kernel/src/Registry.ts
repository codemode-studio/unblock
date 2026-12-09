import { type ExtensionPoint, Registry } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

type AnyContribution = ExtensionPoint.Contribution<unknown, unknown>;

export const layer = Layer.sync(Registry, () => {
  const byPoint = new Map<string, Array<AnyContribution>>();

  return Registry.of({
    contribute: (point, contribution) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const list = byPoint.get(point.id) ?? [];
          list.push(contribution);
          byPoint.set(point.id, list);
        }),
        () =>
          Effect.sync(() => {
            const list = byPoint.get(point.id) ?? [];
            const index = list.indexOf(contribution);
            if (index !== -1) list.splice(index, 1);
          }),
      ),
    contributions: <Descriptor, Implementation>(
      point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
    ) =>
      Effect.sync(
        () =>
          // The map is keyed by point id, and a point's id fixes its types.
          [...(byPoint.get(point.id) ?? [])] as ReadonlyArray<
            ExtensionPoint.Contribution<Descriptor, Implementation>
          >,
      ),
  });
});
