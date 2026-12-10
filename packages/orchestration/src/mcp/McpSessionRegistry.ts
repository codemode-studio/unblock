// Stand-in for T3 Code's apps/server/src/mcp/McpSessionRegistry.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Issues each provider session's credential for the MCP server the host supplies; ADE's own server plugs in here.

import type { ProviderInstanceId, ThreadId } from "@ade/orchestration-contracts";
import type { McpProviderSessionConfig } from "@ade/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { McpCapability, McpThreadInvocationScope } from "./McpInvocationContext.ts";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpCapability>;
  readonly subagent?: boolean;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (rawToken: string) => Effect.Effect<McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("ade/mcp/McpSessionRegistry") {}

export const touchActiveMcpThread = (_threadId: ThreadId): Effect.Effect<void> => Effect.void;

export const layer = (credentials: Pick<McpSessionRegistryShape, "issue" | "resolve">) =>
  Layer.succeed(McpSessionRegistry, {
    ...credentials,
    touch: () => Effect.void,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  });
