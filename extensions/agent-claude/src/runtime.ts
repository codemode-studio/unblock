import {
  type ClaudeSettings,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  type ModelSelection,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as TextWriter from "@unblock/orchestration/host/text-writer";
import * as McpGateway from "@unblock/orchestration/mcp/McpGateway";
import * as ClaudeAdapter from "@unblock/orchestration/orchestration/Adapters/ClaudeAdapter";
import type { ClaudeModelCatalog } from "@unblock/orchestration/provider/ClaudeModelCatalog";
import type { ClaudeScopedLimitNames } from "@unblock/orchestration/provider/claudeUsageLimits";
import { mergeClaudeProcessEnvironment } from "@unblock/orchestration/provider/Drivers/ClaudeHome";
import * as ServerSettings from "@unblock/orchestration/serverSettings";
import { makeClaudeTextGeneration } from "@unblock/orchestration/textGeneration/ClaudeTextGeneration";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import type { ProviderUsageLimitsReport } from "@unblock/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Ref from "effect/Ref";

import { DEFAULT_IDENTITY, type Identity } from "./claude.ts";
import { claudeHostEnvironment } from "./environment.ts";

export const adapterFor = (
  settings: ClaudeSettings,
  onUsageLimits: (report: ProviderUsageLimitsReport) => Effect.Effect<void>,
  identity: Identity = DEFAULT_IDENTITY,
  scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
  modelCatalog?: Effect.Effect<ClaudeModelCatalog>,
  mcpOnFirstUse: Effect.Effect<boolean> = Effect.succeed(false),
) =>
  Effect.gen(function* () {
    const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
      settings.homePath,
    );
    const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
    const layerGateway = Option.match(gateway, {
      onNone: () => Layer.empty,
      onSome: (service) =>
        Layer.succeed(McpGateway.McpGateway, {
          ...service,
          stdio: (threadId, credentialId) =>
            Effect.flatMap(mcpOnFirstUse, (onFirstUse) =>
              onFirstUse ? service.stdio(threadId, credentialId) : Effect.succeed(undefined),
            ),
        }),
    });
    return yield* ClaudeAdapter.createClaudeAdapter(
      {
        instanceId: identity.id,
        displayName: identity.id === DEFAULT_IDENTITY.id ? undefined : identity.name,
        environment: [],
        enabled: true,
        config: { ...settings, homePath },
      },
      {
        onUsageLimits,
        ...(scopedLimitNames === undefined ? {} : { scopedLimitNames }),
        ...(modelCatalog === undefined ? {} : { modelCatalog }),
      },
    ).pipe(
      Effect.provideService(HostProcess.Environment, hostEnvironment),
      Effect.provide(
        ClaudeAdapter.layerQueryRunner.pipe(Layer.provide([ServerSettings.layer, layerGateway])),
      ),
    );
  });

const smallModel = (identity: Identity): ModelSelection => ({
  instanceId: identity.id,
  model: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ClaudeAdapter.CLAUDE_PROVIDER] ?? "haiku",
});

export const textGenerationFor = (
  settings: ClaudeSettings,
  identity: Identity = DEFAULT_IDENTITY,
  modelCatalog?: Effect.Effect<ClaudeModelCatalog>,
) =>
  Effect.gen(function* () {
    const { environment: hostEnvironment, homePath } = yield* claudeHostEnvironment(
      settings.homePath,
    );
    const resolvedSettings: ClaudeSettings = { ...settings, homePath };
    const environment = yield* mergeClaudeProcessEnvironment(
      resolvedSettings,
      undefined,
      hostEnvironment,
    );
    const binaryPath = expandHomePath(settings.binaryPath, yield* HostProcess.HomeDirectory);
    const claude = yield* makeClaudeTextGeneration(
      { ...resolvedSettings, binaryPath },
      environment,
      modelCatalog,
    );
    return TextWriter.withDefaultModel(claude, smallModel(identity));
  });
