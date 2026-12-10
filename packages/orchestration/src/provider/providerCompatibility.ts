// Stand-in for T3 Code's apps/server/src/provider/providerCompatibility.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// With no compatibility advisories in this build, no provider version is refused as broken.

import type {
  ProviderInstanceId,
  ProviderSetupError,
  ServerProviderCompatibilityAdvisory,
} from "@ade/orchestration-contracts";

export function brokenRuntimeError(_input: {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly version: string;
  readonly advisory: ServerProviderCompatibilityAdvisory | undefined;
  readonly action?: string;
}): ProviderSetupError | undefined {
  return undefined;
}
