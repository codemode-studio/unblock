import type { EnvironmentId } from "@unblock/orchestration-contracts";
import * as Effect from "effect/Effect";

import type * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";

/** Credentials for an MCP endpoint nothing serves, for a runtime with no kernel behind it. */
export const unservedMcp = (
  environmentId: EnvironmentId,
): Effect.Effect<McpSessionRegistry.McpCredentials> =>
  Effect.succeed({
    issue: (request) =>
      Effect.succeed({
        config: {
          environmentId,
          threadId: request.threadId,
          providerSessionId: `mcp:${request.threadId}`,
          providerInstanceId: request.providerInstanceId,
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: `Bearer mcp:${request.threadId}`,
          browserToolsAvailable: false,
        },
      }),
    resolve: () => Effect.undefined,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  });
