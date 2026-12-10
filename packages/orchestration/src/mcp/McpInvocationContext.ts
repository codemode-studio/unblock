// Stand-in for T3 Code's apps/server/src/mcp/McpInvocationContext.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// What a session's MCP credential names: its thread and capabilities.

import type { ProviderInstanceId, ThreadId } from "@unblock/orchestration-contracts";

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
