// Stand-in for T3 Code's apps/server/src/policy/ManagedPolicy.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Managed policies are not in this build: no document yields no summary, and a document is refused.

import type { ManagedPolicyDocument, ManagedPolicySummary } from "@unblock/orchestration-contracts";
import * as Effect from "effect/Effect";

export const fromDocument = (
  path: string,
  document: ManagedPolicyDocument | undefined,
): Effect.Effect<{ readonly path: string; readonly summary: ManagedPolicySummary | undefined }> =>
  document === undefined
    ? Effect.succeed({ path, summary: undefined })
    : Effect.die(new Error(`Managed policies are not supported in this build: ${path}.`));
