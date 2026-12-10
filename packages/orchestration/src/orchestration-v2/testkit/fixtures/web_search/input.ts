// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/web_search/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { type OrchestratorFixtureInput, WEB_SEARCH_PROMPT } from "../shared.ts";

export function webSearchInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: WEB_SEARCH_PROMPT }],
  };
}
