// Stand-in for T3 Code's apps/server/src/mcp/McpSessionRegistry.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Issues each provider session's credential for the MCP server the host supplies; Unblock's own server plugs in here.

import type { ProviderInstanceId, ThreadId } from "@unblock/orchestration-contracts";
import type { McpProviderSessionConfig } from "@unblock/provider-core/server/mcpSession";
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
  /** The agent's variables for a session that starts with a credential issued earlier, read as they are now. */
  readonly agentEnvironment?: (
    config: McpProviderSessionConfig,
  ) => Effect.Effect<Readonly<Record<string, string>> | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("un/mcp/McpSessionRegistry") {}

export const touchActiveMcpThread = (_threadId: ThreadId): Effect.Effect<void> => Effect.void;

export type McpCredentials = Omit<McpSessionRegistryShape, "touch">;

export const layer = <R>(credentials: Effect.Effect<McpCredentials, never, R>) =>
  Layer.effect(
    McpSessionRegistry,
    Effect.map(credentials, (issued) => ({ ...issued, touch: () => Effect.void })),
  );
