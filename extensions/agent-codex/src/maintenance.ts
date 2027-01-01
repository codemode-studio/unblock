// Who owns a standalone install and where its channel's release is named follow T3 Code
// (https://github.com/pingdotgg/t3code), apps/server/src/provider/Drivers/CodexDriver.ts at commit b8dbec2cb.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { type CodexSettings, ProviderDriverKind } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import {
  lookUpLatestVersion,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  type ProviderMaintenanceResolverServices,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@unblock/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";

import { codexHostEnvironment, effectiveHome } from "./environment.ts";

const DRIVER = ProviderDriverKind.make("codex");
const CHANNEL = "https://releases.openai.com/codex/channels/latest";
const Release = Schema.Struct({ tag_name: Schema.String });

/** The home a standalone install lives in, which its updater is told through CODEX_HOME. */
const standaloneHome = (commandPath: string) =>
  /^(.+)\/packages\/standalone\//i.exec(commandPath.replaceAll("\\", "/"))?.[1];

const resolverFor = (home: string) =>
  makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => standaloneHome(commandPath) !== undefined,
      requiresCommandPath: true,
      env: ({ realCommandPath, resolvedCommandPath }) => ({
        CODEX_HOME: standaloneHome(realCommandPath) ?? standaloneHome(resolvedCommandPath) ?? home,
      }),
    },
  });

export const make = Effect.fnUntraced(function* (settings: CodexSettings, npmCacheDir: string) {
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const http = yield* HttpClient.HttpClient;
  const userHome = yield* HostProcess.HomeDirectory;
  const { environment } = yield* codexHostEnvironment(settings.homePath);
  const resolve = yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(
      resolverFor(effectiveHome(settings.homePath, userHome, environment)),
      {
        binaryPath: expandHomePath(settings.binaryPath, userHome),
        env: environment,
        npmCacheDir,
      },
    ).pipe(Effect.provideContext(services)),
  );
  const newest = http.get(CHANNEL).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
    Effect.map(({ tag_name }) => /^rust-v(\d+\.\d+\.\d+)$/.exec(tag_name)?.[1] ?? null),
    lookUpLatestVersion,
  );
  const withChannel: typeof resolve = (options) =>
    Effect.map(resolve(options), (capabilities) =>
      capabilities.update?.lockKey === `${DRIVER}-native`
        ? {
            ...capabilities,
            latestVersion: null,
            latestVersionCacheKey: CHANNEL,
            lookupLatestVersion: newest,
          }
        : capabilities,
    );
  return withChannel;
});
