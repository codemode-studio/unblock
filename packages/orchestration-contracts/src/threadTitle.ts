// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/contracts/src/threadTitle.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-contracts/LICENSE-T3CODE.

import * as Schema from "effect/Schema";

import { CommandId, IsoDateTime } from "./baseSchemas.ts";

export const ThreadTitleRegeneration = Schema.Struct({
  requestId: CommandId,
  startedAt: IsoDateTime,
});
export type ThreadTitleRegeneration = typeof ThreadTitleRegeneration.Type;

export const ThreadTitleRegenerationStatus = Schema.Literals(["renamed", "unchanged", "failed"]);
export type ThreadTitleRegenerationStatus = typeof ThreadTitleRegenerationStatus.Type;

export const ThreadTitleRegenerationOutcome = Schema.Struct({
  status: ThreadTitleRegenerationStatus,
  message: Schema.optional(Schema.String),
});
export type ThreadTitleRegenerationOutcome = typeof ThreadTitleRegenerationOutcome.Type;

export const LastThreadTitleRegeneration = Schema.Struct({
  ...ThreadTitleRegenerationOutcome.fields,
  requestId: CommandId,
  completedAt: IsoDateTime,
});
export type LastThreadTitleRegeneration = typeof LastThreadTitleRegeneration.Type;
