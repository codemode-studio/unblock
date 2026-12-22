// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/persistence/Migrations/172_PullRequestWatchCandidateIndex.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "../../orchestration/pullRequestWatch.ts";

/**
 * The shell index, live thread lists and keep-awake find pull request watches here instead of
 * parsing every linked thread's payload; settled threads keep merged links indefinitely.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pull_request_watch_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE ${PULL_REQUEST_WATCH_CANDIDATE_CONDITION}
  `);
});
