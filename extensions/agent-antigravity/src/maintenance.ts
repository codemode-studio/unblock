// Which install `agy update` replaces and where its newest release is named follow T3 Code
// (https://github.com/pingdotgg/t3code), apps/server/src/provider/Drivers/AntigravityDriver.ts at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import {
  lookUpLatestVersion,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolverServices,
  readWrapperScript,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@unblock/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { type Chosen, DRIVER } from "./antigravity.ts";
import { hostEnvironment, resolveProfile } from "./environment.ts";

const MANIFESTS = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const Manifest = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/u)),
});

const target = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const arch = (yield* HostProcess.Architecture) === "arm64" ? "arm64" : "amd64";
  const musl = platform === "linux" && (yield* HostProcess.LinuxLibc) === "musl";
  return `${platform === "win32" ? "windows" : platform}_${arch}${musl ? "_musl" : ""}`;
});

const newest = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const response = yield* http.get(`${MANIFESTS}/${yield* target}.json`);
  return yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Manifest)),
    Effect.map(({ version }) => version),
  );
}).pipe(lookUpLatestVersion);

/** `agy update` replaces only the file its own installer put at ~/.local/bin/agy. */
const resolverFor = (
  userHome: string,
  lookupLatestVersion: Effect.Effect<string | null>,
): ProviderMaintenanceCapabilitiesResolver => ({
  resolve: Effect.fnUntraced(function* (context) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const input = { provider: DRIVER, packageName: null };
    if (context === null) return makeManualOnlyProviderMaintenanceCapabilities(input);
    const { realCommandPath } = context;
    const realHome = yield* fs.realPath(userHome).pipe(Effect.orElseSucceed(() => userHome));
    const official = [userHome, realHome].some(
      (home) => realCommandPath === path.join(home, ".local", "bin", "agy"),
    );
    const writable = yield* Effect.all(
      [realCommandPath, path.dirname(realCommandPath)].map((each) =>
        fs.access(each, { writable: true }),
      ),
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const isScript = (yield* readWrapperScript(realCommandPath)).startsWith("#!");
    if (!official || !writable || isScript) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        ...input,
        installPath: realCommandPath,
        lookupLatestVersion,
      });
    }
    return {
      ...makeProviderMaintenanceCapabilities({
        ...input,
        updateExecutable: realCommandPath,
        updateArgs: ["update"],
        updateLockKey: `${DRIVER}-path:${normalizeCommandPath(realCommandPath)}`,
        updateCommand: "agy update",
        platform: context.platform,
        env: { ...context.env, AGY_CLI_DISABLE_AUTO_UPDATE: undefined },
        latestVersion: null,
        lookupLatestVersion,
      }),
      latestVersionCacheKey: `${DRIVER}-manifest`,
      requireVerifiedLatestVersion: true,
    };
  }),
});

export const make = Effect.fnUntraced(function* (chosen: Chosen, npmCacheDir: string) {
  const services = yield* Effect.context<
    ProviderMaintenanceResolverServices | HttpClient.HttpClient
  >();
  const userHome = yield* HostProcess.HomeDirectory;
  const environment = yield* hostEnvironment(resolveProfile(chosen, userHome).explicitHome);
  return yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(
      resolverFor(userHome, Effect.provideContext(newest, services)),
      { binaryPath: expandHomePath(chosen.program, userHome), env: environment, npmCacheDir },
    ).pipe(Effect.provideContext(services)),
  );
});
