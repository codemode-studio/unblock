// Stand-in for T3 Code's apps/server/src/preview/PortScanner.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Local server discovery belongs to browser preview, which is not in this build: no agent server is seen.

import type { ThreadId } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const AGENT_THREAD_ENV = "T3CODE_THREAD_ID";

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly trackAgent: () => () => void;
    readonly hasAgentServerForThreads: (threadIds: ReadonlySet<ThreadId>) => Effect.Effect<boolean>;
  }
>()("t3/preview/PortScanner/PortDiscovery") {}

export const layer = Layer.succeed(PortDiscovery, {
  trackAgent: () => () => {},
  hasAgentServerForThreads: () => Effect.succeed(false),
});

export const layerTest = layer;
