// Stand-in for T3 Code's apps/server/src/provider/providerCompatibility.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// With no compatibility advisories in this build, policies are read but never applied, and no provider version is refused as broken.

import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  ServerProviderCompatibilityAdvisory,
} from "@ade/orchestration-contracts";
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
