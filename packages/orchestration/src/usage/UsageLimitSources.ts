// Stand-in for T3 Code's apps/server/src/usage/UsageLimitSources.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// No usage-limit source is polled in this build; the reference keeps upstream's default of no reset time.

import type { ProviderDriverKind } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
}>("un/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}
