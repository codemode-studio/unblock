// Stand-in for T3 Code's apps/server/src/serverSettings.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// A host passes the settings and says when they change; tests pass overrides to layerTest, which never change.
// No agent process writes settings here: an approval is remembered only for the call it answers.

import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicySummary,
  type ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@unblock/orchestration-contracts";
import { isAgentMcpServerOff } from "@unblock/orchestration-shared/agentTools";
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
    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;
    readonly streamChanges: Stream.Stream<ServerSettings>;
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("un/serverSettings/ServerSettingsService") {}

/** Settings are the host's to write, so a provider that offers to save one is told it was not saved. */
export const refuseUpdate: ServerSettingsService["Service"]["updateSettings"] = () =>
  Effect.fail(new ServerSettingsError({ settingsPath: "settings", operation: "write-file" }));

export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) =>
  Layer.succeed(ServerSettingsService, {
    managedPolicy,
    getSettings: Effect.succeed(deepMerge(DEFAULT_SERVER_SETTINGS, overrides)),
    updateSettings: refuseUpdate,
    streamChanges: Stream.empty,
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
        Effect.map(
          (current) =>
            current.dismissedMcpSignIns.includes(server) || isAgentMcpServerOff(current, server),
        ),
        Effect.orElseSucceed(() => false),
      );
