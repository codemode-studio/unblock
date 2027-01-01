// The installs OpenCode and GitHub Copilot update themselves follow T3 Code
// (https://github.com/pingdotgg/t3code), packages/provider-opencode/src/server/driver.ts and
// packages/provider-copilot/src/server/maintenance.ts at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { ProviderDriverKind } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolverServices,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@unblock/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import { fetchLatestFxVersion, makeFxMaintenance } from "@unblock/provider-fx/server/maintenance";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";

import { hostEnvironment } from "./acp.ts";
import type { Agent } from "./agents.ts";

/** The home whose `.opencode/bin` its install script fills. */
const openCodeHome = (commandPath: string) =>
  /^(.+)\/\.opencode\/bin\/opencode$/.exec(commandPath)?.[1];

type Maintained = Agent & { readonly updates: NonNullable<Agent["updates"]> };

const resolverFor = (
  agent: Maintained,
  version: string | undefined,
): Effect.Effect<ProviderMaintenanceCapabilitiesResolver, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const provider = ProviderDriverKind.make(agent.id);
    switch (agent.updates) {
      case "copilot":
        return makePackageManagedProviderMaintenanceResolver({
          provider,
          npmPackageName: "@github/copilot",
          mise: { tool: "copilot" },
          nativeUpdate: { args: ["--no-auto-update", "update"] },
        });
      case "opencode": {
        const isSecond = Number.parseInt(version ?? "", 10) >= 2;
        return makePackageManagedProviderMaintenanceResolver({
          provider,
          npmPackageName: isSecond ? "@opencode/cli" : "opencode-ai",
          mise: { tool: "opencode", upgrade: isSecond },
          nativeUpdate: {
            args: ["upgrade", "--method", "curl"],
            isCommandPath: (commandPath) => openCodeHome(commandPath) !== undefined,
            requiresCommandPath: true,
            env: ({ realCommandPath, resolvedCommandPath }) => {
              const home = openCodeHome(realCommandPath) ?? openCodeHome(resolvedCommandPath);
              return home === undefined ? {} : { HOME: home };
            },
          },
        });
      }
      case "fx": {
        const http = yield* HttpClient.HttpClient;
        return makeFxMaintenance(
          fetchLatestFxVersion().pipe(Effect.provideService(HttpClient.HttpClient, http)),
        );
      }
    }
  });

export const make = Effect.fnUntraced(function* (
  agent: Maintained,
  version: string | undefined,
  npmCacheDir: string,
) {
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const resolver = yield* resolverFor(agent, version);
  return yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(resolver, {
      binaryPath: expandHomePath(agent.program, yield* HostProcess.HomeDirectory),
      env: yield* hostEnvironment,
      npmCacheDir,
    }).pipe(Effect.provideContext(services)),
  );
});
