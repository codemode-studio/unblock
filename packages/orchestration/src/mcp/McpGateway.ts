// Stand-in for T3 Code's apps/server/src/mcp/McpGateway.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// No upstream MCP server is proxied in this build: a session keeps the tools it was given.

import type { ProviderInstanceId, ThreadId } from "@unblock/orchestration-contracts";
import type { McpProviderSessionTools } from "@unblock/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { StdioRoutes } from "./StdioMcp.ts";

export interface McpGatewayRouteInput {
  readonly enabled: boolean;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly credentialId: string;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly tools: McpProviderSessionTools;
}

export class McpGateway extends Context.Service<
  McpGateway,
  {
    readonly route: (input: McpGatewayRouteInput) => Effect.Effect<McpProviderSessionTools>;
    readonly stdio: (
      threadId: ThreadId,
      credentialId: string,
    ) => Effect.Effect<StdioRoutes | undefined>;
    readonly signInRequired: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
  }
>()("un/mcp/McpGateway") {}

export const layer = Layer.succeed(McpGateway, {
  route: ({ tools }) => Effect.succeed(tools),
  stdio: () => Effect.succeed(undefined),
  signInRequired: () => Effect.succeed(false),
  forgetThread: () => Effect.void,
  revokeCredential: () => Effect.void,
});
