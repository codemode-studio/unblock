// Stand-in for T3 Code's apps/server/src/serverSettings.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// A host passes the settings and says when they change; tests pass overrides to layerTest, which never change.

import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicySummary,
  type ServerSettings,
  type ServerSettingsError,
} from "@unblock/orchestration-contracts";
import { type DeepPartial, deepMerge } from "@unblock/orchestration-shared/Struct";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly managedPolicy?: ManagedPolicySummary | undefined;
    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("un/serverSettings/ServerSettingsService") {}

export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) =>
  Layer.succeed(ServerSettingsService, {
    managedPolicy,
    getSettings: Effect.succeed(deepMerge(DEFAULT_SERVER_SETTINGS, overrides)),
    subscribeChanges: Effect.succeed(Stream.empty),
  });

export const layer = layerTest();

export const mcpSignInNoticeDismissed = (
  settings: Option.Option<ServerSettingsService["Service"]>,
  server: string,
) =>
  Option.isNone(settings)
    ? Effect.succeed(false)
    : settings.value.getSettings.pipe(
        Effect.map((current) => current.dismissedMcpSignIns.includes(server)),
        Effect.orElseSucceed(() => false),
      );
