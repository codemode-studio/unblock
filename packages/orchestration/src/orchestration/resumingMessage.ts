// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/resumingMessage.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

/** A message that resumes a settled thread. Migration 186 has its partial index. */
export const resumingMessageCondition = (payload: string) =>
  `CASE WHEN json_valid(${payload}) THEN
    json_extract(${payload}, '$.createdBy') = 'user'
    OR (json_extract(${payload}, '$.createdBy') = 'agent'
      AND json_extract(${payload}, '$.creationSource') = 'mcp')
  END`;
