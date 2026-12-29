// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/ProviderEventLoggers.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import type { ThreadId } from "@unblock/orchestration-contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface EventNdjsonLogger {
  readonly filePath: string;
  readonly write: (event: unknown, threadId: ThreadId | null) => Effect.Effect<void>;
  readonly close: () => Effect.Effect<void>;
}

export class ProviderEventLoggers extends Context.Service<
  ProviderEventLoggers,
  {
    readonly native: EventNdjsonLogger | undefined;
    readonly canonical: EventNdjsonLogger | undefined;
  }
>()("@unblock/provider-core/server/ProviderEventLoggers") {}

export const NoOpProviderEventLoggers: ProviderEventLoggers["Service"] = {
  native: undefined,
  canonical: undefined,
};
