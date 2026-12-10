// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/malformed_session_update/input.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { OrchestratorFixtureInput } from "../shared.ts";

export const MALFORMED_SESSION_UPDATE_PROMPT =
  "Respond with the following text: malformed update fixture ok";

export function malformedSessionUpdateInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: MALFORMED_SESSION_UPDATE_PROMPT }],
  };
}
