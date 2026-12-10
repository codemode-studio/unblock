// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/claude_mcp_tool_presentation/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_MCP_TOOL_PRESENTATION_PROMPT = [
  "Do exactly this, one tool call at a time, with no other tool calls:",
  '1) Call the Firecrawl firecrawl_scrape tool on https://example.com with formats ["markdown"].',
  "2) Call the Firecrawl firecrawl_map tool on https://example.com with limit 1.",
  "3) Reply with exactly: mcp presentation fixture complete",
].join("\n");

export function claudeMcpToolPresentationInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: CLAUDE_MCP_TOOL_PRESENTATION_PROMPT }],
  };
}
