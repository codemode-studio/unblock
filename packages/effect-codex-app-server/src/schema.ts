// Stand-in for T3 Code's packages/effect-codex-app-server/src/schema.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Only the two MCP elicitation types the ported elicitation helper names; the generated Codex schema is not in this build.

import type * as Schema from "effect/Schema";

interface McpServerElicitationRequestBase {
  readonly serverName: string;
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly _meta?: Schema.Json;
  readonly message: string;
}

export type McpServerElicitationRequestParams =
  | (McpServerElicitationRequestBase & {
      readonly mode: "form" | "openai/form" | "openaiForm";
      readonly requestedSchema: Schema.Json;
    })
  | (McpServerElicitationRequestBase & {
      readonly elicitationId: string;
      readonly mode: "url";
      readonly url: string;
    });

export type McpServerElicitationRequestResponse = {
  readonly _meta?: Schema.Json;
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Schema.Json;
};
