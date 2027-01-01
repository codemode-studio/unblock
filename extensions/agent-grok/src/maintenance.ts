import { ProviderDriverKind } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import {
  lookUpLatestVersion,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  type ProviderMaintenanceResolverServices,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@unblock/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@unblock/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";

import { hostEnvironment } from "./environment.ts";
import type { Chosen } from "./grok.ts";

const DRIVER = ProviderDriverKind.make("grok");

/** The home of a standalone install, whose `bin/grok` links to `downloads/grok-<version>-<system>`. */
const standaloneHome = (commandPath: string) =>
  /^(.+)\/downloads\/grok-\d[^/]*$/.exec(commandPath.replaceAll("\\", "/"))?.[1];

const resolver = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER,
  npmPackageName: "@xai-official/grok",
  nativeUpdate: {
    args: ["update"],
    isCommandPath: (commandPath) => standaloneHome(commandPath) !== undefined,
    requiresCommandPath: true,
    env: ({ realCommandPath }) => {
      const home = standaloneHome(realCommandPath);
      return home === undefined ? {} : { GROK_HOME: home };
    },
  },
});

const Checked = Schema.fromJsonString(
  Schema.Struct({ latestVersion: Schema.NullOr(Schema.String) }),
);

export const make = Effect.fnUntraced(function* (chosen: Chosen, npmCacheDir: string) {
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const userHome = yield* HostProcess.HomeDirectory;
  const environment = yield* hostEnvironment(chosen);
  const resolve = yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(resolver, {
      binaryPath: expandHomePath(chosen.program, userHome),
      env: environment,
      npmCacheDir,
    }).pipe(Effect.provideContext(services)),
  );
  const withChannel: typeof resolve = (options) =>
    Effect.map(resolve(options), (capabilities) => {
      const { update } = capabilities;
      if (update?.lockKey !== `${DRIVER}-native`) return capabilities;
      const env: NodeJS.ProcessEnv = { ...environment, ...update.env };
      return {
        ...capabilities,
        latestVersion: null,
        latestVersionCacheKey: ["grok-native", update.executable, env.GROK_HOME].join("\0"),
        // Asks the program itself, which knows the release channel this install follows.
        lookupLatestVersion: spawnAndCollect(
          update.executable,
          ChildProcess.make(update.executable, ["update", "--check", "--json"], {
            env,
            stdin: "ignore",
          }),
        ).pipe(
          Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(Checked)(stdout.trim())),
          Effect.map(({ latestVersion }) => latestVersion),
          lookUpLatestVersion,
          Effect.provideContext(services),
        ),
      };
    });
  return withChannel;
});
