// Stand-in for T3 Code's apps/server/src/mcp/CommandRelay.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// The mcp-servers extension runs Unblock's own command servers, so nothing provides this service.

import type {
  McpCommandHost,
  McpProviderSessionConfig,
} from "@unblock/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class CommandRelay extends Context.Service<
  CommandRelay,
  {
    readonly relay: (
      session: McpProviderSessionConfig,
      host: McpCommandHost,
    ) => Effect.Effect<McpProviderSessionConfig>;
  }
>()("un/mcp/CommandRelay") {}
