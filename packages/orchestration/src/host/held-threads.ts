import type { OrchestrationV2AppThread } from "@unblock/orchestration-contracts/orchestrationV2";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** Why nothing may start in a thread now, asked under its lock as a run is about to be written. */
export type HeldBy = (
  thread: Pick<OrchestrationV2AppThread, "id" | "workflowRun">,
) => Effect.Effect<string | undefined>;

export const HeldThreads = Context.Reference<HeldBy | undefined>("un/orchestration/HeldThreads", {
  defaultValue: () => undefined,
});
