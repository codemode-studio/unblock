// Stand-in for T3 Code's apps/server/src/mcp/McpGateway.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// No upstream MCP server is proxied in this build: a session keeps the tools it was given.

import type { ProviderInstanceId, ThreadId } from "@unblock/orchestration-contracts";
import type { McpProviderSessionTools } from "@unblock/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
    readonly signInRequired: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
  }
>()("un/mcp/McpGateway") {}

export const layer = Layer.succeed(McpGateway, {
  route: ({ tools }) => Effect.succeed(tools),
  signInRequired: () => Effect.succeed(false),
  forgetThread: () => Effect.void,
  revokeCredential: () => Effect.void,
});
