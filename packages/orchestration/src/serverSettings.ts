// Stand-in for T3 Code's apps/server/src/serverSettings.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Settings are upstream's defaults, fixed for the process; tests pass overrides to layerTest.

import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicySummary,
  type ServerSettings,
  type ServerSettingsError,
} from "@ade/orchestration-contracts";
import { type DeepPartial, deepMerge } from "@ade/orchestration-shared/Struct";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly managedPolicy?: ManagedPolicySummary | undefined;
    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
  }
>()("t3/serverSettings/ServerSettingsService") {}

export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) =>
  Layer.succeed(ServerSettingsService, {
    managedPolicy,
    getSettings: Effect.succeed(deepMerge(DEFAULT_SERVER_SETTINGS, overrides)),
  });

export const layer = layerTest();
