// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/delegatedTaskMessage.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

/**
 * A user message that marks its run as a monitor update or a delegated-completion wake: what
 * `delegatedTaskProgress` and `delegatedTaskRuns` read. The partial index on it is only used when
 * the read spells this text the same way.
 */
export const DELEGATED_TASK_MESSAGE_CONDITION = `role = 'user' AND json_valid(payload_json) AND (
  json_extract(payload_json, '$.notification.source.kind') = 'monitor'
  OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL
)`;
