// Stand-in for T3 Code's apps/server/src/provider/providerMaintenanceCommandCoordinator.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// This build updates no provider, so no installation is ever being replaced. Upstream marks one with
// proper-lockfile, whose signal-exit hooks every termination signal and can end the kernel itself.

import * as Effect from "effect/Effect";

import type { InstallingMarker } from "./ProviderInstallationGate.ts";

export const fileInstallingMarker = (): InstallingMarker => ({
  isInstalling: () => Effect.succeed(false),
  hold: () => Effect.void,
});
