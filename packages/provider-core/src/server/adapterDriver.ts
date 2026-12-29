// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/adapterDriver.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import { ProviderDriverKind, ProviderInstanceId } from "@unblock/orchestration-contracts/providerInstance";
import type { ProviderDriverCreateInput } from "./driver.ts";
export type { ProviderDriverCreateInput as ProviderAdapterDriverCreateInput } from "./driver.ts";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";

export class ProviderAdapterDriverCreateError extends Schema.TaggedError<ProviderAdapterDriverCreateError>()(
  "ProviderAdapterDriverCreateError",
  {
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create orchestration-v2 provider adapter ${this.instanceId} (${this.driver}): ${this.detail}`;
  }
}

export interface ProviderAdapterDriver<Config, R = never> {
  readonly create: (
    input: ProviderDriverCreateInput<Config>,
  ) => Effect.Effect<
    ProviderAdapter.ProviderAdapter["Service"],
    ProviderAdapterDriverCreateError,
    R | Scope.Scope
  >;
}
