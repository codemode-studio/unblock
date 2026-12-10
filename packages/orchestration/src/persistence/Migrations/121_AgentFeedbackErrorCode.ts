// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/121_AgentFeedbackErrorCode.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The failed tool call an unprompted report follows. With the subject it names the problem, so
  // a repeat of one is found here and kept on this machine.
  yield* sql`ALTER TABLE agent_feedback ADD COLUMN error_code TEXT`;
  yield* sql`CREATE INDEX agent_feedback_problem_idx ON agent_feedback(subject, created_at)`;
});
