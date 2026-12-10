// Stand-in for T3 Code's apps/server/src/provider/providerCompatibility.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// With no compatibility advisories in this build, policies are read but never applied, and no provider version is refused as broken.

import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  ServerProviderCompatibilityAdvisory,
} from "@unblock/orchestration-contracts";
import * as Schema from "effect/Schema";

export const ProviderCompatibilityPolicy = Schema.Unknown;
export type ProviderCompatibilityPolicy = typeof ProviderCompatibilityPolicy.Type;

export function resolveProviderCompatibility(
  _policies: ReadonlyArray<ProviderCompatibilityPolicy> | undefined,
  _driver: ProviderDriverKind,
  _version: string | null,
): ServerProviderCompatibilityAdvisory | undefined {
  return undefined;
}

export function brokenRuntimeError(_input: {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly version: string;
  readonly advisory: ServerProviderCompatibilityAdvisory | undefined;
  readonly action?: string;
}): ProviderSetupError | undefined {
  return undefined;
}
