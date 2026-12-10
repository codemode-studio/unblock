// Stand-in for T3 Code's apps/server/src/preview/PortScanner.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Local server discovery belongs to browser preview, which is not in this build: no agent server is seen.

import type { ThreadId } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const AGENT_THREAD_ENV = "UNBLOCK_THREAD_ID";

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly trackAgent: () => () => void;
    readonly hasAgentServerForThreads: (threadIds: ReadonlySet<ThreadId>) => Effect.Effect<boolean>;
  }
>()("un/preview/PortScanner/PortDiscovery") {}

export const layer = Layer.succeed(PortDiscovery, {
  trackAgent: () => () => {},
  hasAgentServerForThreads: () => Effect.succeed(false),
});

export const layerTest = layer;
