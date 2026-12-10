// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/testkit/fixtures/provider_thread_resume/input.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import {
  PROVIDER_THREAD_RESUME_FIRST_PROMPT,
  PROVIDER_THREAD_RESUME_SECOND_PROMPT,
  type OrchestratorFixtureInput,
} from "../shared.ts";

/** Exceed the 30-minute idle timeout to force a fresh process; the second prompt requires resumed history. */
export function providerThreadResumeInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: PROVIDER_THREAD_RESUME_FIRST_PROMPT },
      { type: "advance_clock", duration: "31 minutes", releasesProviderSession: true },
      { type: "message", text: PROVIDER_THREAD_RESUME_SECOND_PROMPT },
    ],
  };
}
