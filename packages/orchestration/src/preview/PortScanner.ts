// Stand-in for T3 Code's apps/server/src/preview/PortScanner.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Local server discovery belongs to browser preview, which is not in this build: no agent server is seen.

import type { ThreadId } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

export const AGENT_THREAD_ENV = "UNBLOCK_THREAD_ID";
export const AGENT_MCP_SERVER_ENV = "UNBLOCK_MCP_SERVER";

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly trackAgent: () => () => void;
    readonly watchAgentCommandStops: (
      watcher: AgentCommandStopWatcher,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly hasAgentServerForThreads: (threadIds: ReadonlySet<ThreadId>) => Effect.Effect<boolean>;
  }
>()("un/preview/PortScanner/PortDiscovery") {}

export interface AgentCommandStopWatcher {
  readonly variable: string;
  readonly onStop: (command: string) => Effect.Effect<void>;
  readonly onStopAbandoned: (command: string) => Effect.Effect<void>;
}

export const layer = Layer.succeed(PortDiscovery, {
  trackAgent: () => () => {},
  watchAgentCommandStops: () => Effect.void,
  hasAgentServerForThreads: () => Effect.succeed(false),
});

export const layerTest = layer;
