import { Command, ExtensionPoint, Registry } from "@unblock/sdk";
import * as Effect from "effect/Effect";

/** What automations and bots need to know of the agents threads can run. */
export const point = ExtensionPoint.make<
  {
    readonly id: string;
    readonly unattended?: { readonly allowed: boolean; readonly notice: string } | undefined;
  },
  never
>("threads/provider");

/** Why no automation or bot may use this agent, when its terms rule them out. */
export const refusal = Effect.map(
  Registry,
  (registry) => (instanceId: string) =>
    Effect.map(registry.descriptors(point), (all) => {
      const limit = all.find(({ descriptor }) => descriptor.id === instanceId)?.descriptor
        .unattended;
      return limit?.allowed === false ? limit.notice : undefined;
    }),
);

/** Refuses an agent whose terms rule out automations and bots. */
export const checker = Effect.map(
  refusal,
  (refusalOf) => (model: { readonly instanceId: string } | undefined) =>
    model === undefined
      ? Effect.void
      : Effect.flatMap(refusalOf(model.instanceId), (reason) =>
          reason === undefined ? Effect.void : Effect.fail(new Command.Failure({ reason })),
        ),
);
