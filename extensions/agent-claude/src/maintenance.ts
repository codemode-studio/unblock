import type { ClaudeSettings } from "@unblock/orchestration-contracts";
import { makeClaudeMaintenanceResolution } from "@unblock/orchestration/provider/Drivers/ClaudeMaintenance";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";

import { claudeHostEnvironment } from "./environment.ts";

export const make = (settings: ClaudeSettings, npmCacheDir: string) =>
  Effect.flatMap(claudeHostEnvironment(settings.homePath), ({ environment, userHome }) =>
    makeClaudeMaintenanceResolution({
      binaryPath: expandHomePath(settings.binaryPath, userHome),
      env: environment,
      npmCacheDir,
    }),
  );
