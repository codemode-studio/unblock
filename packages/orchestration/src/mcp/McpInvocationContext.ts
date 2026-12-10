// Stand-in for T3 Code's apps/server/src/mcp/McpInvocationContext.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// What a session's MCP credential names: its thread and capabilities. ADE's MCP server is not in this build.

import type { ProviderInstanceId, ThreadId } from "@ade/orchestration-contracts";

export type McpCapability =
  | "preview"
  | "orchestration"
  | "worktree"
  | "device"
  | "pull-requests"
  | "issues"
  | "background-wait";

export interface McpThreadCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly subagent?: boolean;
}

export interface McpThreadInvocationScope {
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller;
}
