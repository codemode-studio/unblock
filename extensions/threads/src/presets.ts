import * as NodeCrypto from "node:crypto";

import type { Caller } from "@unblock/contracts/caller";
import { SettingLayer } from "@unblock/contracts/setting";
import { TrimmedNonEmptyString } from "@unblock/orchestration-contracts";
import { ProviderOptionSelection } from "@unblock/orchestration-contracts/model";
import { Command, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export const PRESET_ID_MAX_LENGTH = 64;
export const MAX_PRESETS = 50;

export const PresetId = TrimmedNonEmptyString.check(Schema.isMaxLength(PRESET_ID_MAX_LENGTH));
export type PresetId = typeof PresetId.Type;

export const ModelPreset = Schema.Struct({
  id: PresetId,
  name: Schema.optional(TrimmedNonEmptyString),
  instanceId: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
});
export type ModelPreset = typeof ModelPreset.Type;

export const ModelPresets = Schema.Array(ModelPreset);
export type ModelPresets = typeof ModelPresets.Type;

export const ModelOrderMap = Schema.Record(Schema.String, Schema.Array(TrimmedNonEmptyString));
export type ModelOrderMap = typeof ModelOrderMap.Type;

export const ModelPresetsSetting = Setting.make("threads.modelPresets", {
  title: "Model presets",
  description: "Saved model, effort and speed presets in display order.",
  schema: ModelPresets,
  default: [],
  ui: {
    page: "providers",
    scopes: ["user", "space"],
    hidden: true,
  },
});

export const ModelOrderSetting = Setting.make("threads.modelOrder", {
  title: "Model order",
  description: "Custom display order of models in the model picker, grouped by provider id.",
  schema: ModelOrderMap,
  default: {},
  ui: {
    page: "providers",
    scopes: ["user", "space"],
    hidden: true,
  },
});

const LayerInput = Schema.optional(SettingLayer);

const ListPresets = Command.make("threads.listPresets", {
  title: "List model presets",
  description: "Saved model presets in display order and custom model order per provider.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({}),
  output: Schema.Struct({
    presets: ModelPresets,
    modelOrder: ModelOrderMap,
  }),
});

const SavePreset = Command.make("threads.savePreset", {
  title: "Save a model preset",
  description: "Adds a model preset or updates an existing one by id.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    id: Schema.optional(PresetId),
    name: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    instanceId: TrimmedNonEmptyString,
    model: TrimmedNonEmptyString,
    options: Schema.optional(Schema.NullOr(Schema.Array(ProviderOptionSelection))),
    layer: LayerInput,
  }),
  output: Schema.Struct({
    preset: ModelPreset,
    presets: ModelPresets,
  }),
});

const ReorderPresets = Command.make("threads.reorderPresets", {
  title: "Reorder model presets",
  description: "Sets the display order of saved model presets by id.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    ids: Schema.Array(PresetId),
    layer: LayerInput,
  }),
  output: Schema.Struct({
    presets: ModelPresets,
  }),
});

const RemovePreset = Command.make("threads.removePreset", {
  title: "Remove a model preset",
  description: "Removes a saved model preset by id.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    id: PresetId,
    layer: LayerInput,
  }),
  output: Schema.Struct({
    removed: Schema.Boolean,
    presets: ModelPresets,
  }),
});

const ResetPresets = Command.make("threads.resetPresets", {
  title: "Reset model presets",
  description: "Resets saved model presets in the chosen layer.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    layer: LayerInput,
  }),
  output: Schema.Struct({
    presets: ModelPresets,
  }),
});

const ReorderModels = Command.make("threads.reorderModels", {
  title: "Reorder provider models",
  description: "Sets the display order of models for one provider in the model picker.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    instanceId: TrimmedNonEmptyString,
    modelOrder: Schema.Array(TrimmedNonEmptyString),
    layer: LayerInput,
  }),
  output: Schema.Struct({
    instanceId: Schema.String,
    modelOrder: Schema.Array(Schema.String),
  }),
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const decodePresets = Schema.decodeUnknownEffect(Schema.toCodecJson(ModelPresets));
const decodeModelOrder = Schema.decodeUnknownEffect(Schema.toCodecJson(ModelOrderMap));

const exceptThreadAgent = (caller: Caller) =>
  caller.thread === undefined
    ? Effect.void
    : Effect.fail(
        new Command.Failure({
          reason:
            "A thread's agent can read model presets but not change them. Ask the person to change them in Settings or with `un run`.",
        }),
      );

const normalizeOptions = (
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined => {
  if (!options || options.length === 0) return undefined;
  const map = new Map<string, ProviderOptionSelection>();
  for (const entry of options) map.set(entry.id, entry);
  const normalized = [...map.values()];
  return normalized.length > 0 ? normalized : undefined;
};

const generateId = (existing: ReadonlySet<string>): PresetId => {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = PresetId.make(`preset-${NodeCrypto.randomUUID().slice(0, 8)}`);
    if (!existing.has(candidate)) return candidate;
  }
  return PresetId.make(`preset-${NodeCrypto.randomUUID()}`);
};

const targetLayer = (current: SettingLayer | "default", requested?: SettingLayer): SettingLayer =>
  requested ?? (current === "default" ? "user" : current);

export const register = Effect.gen(function* () {
  const writing = yield* Semaphore.make(1);

  const readPresets = Effect.fnUntraced(function* (layer?: SettingLayer) {
    const state = yield* Setting.inspect(ModelPresetsSetting.id, layer);
    return { presets: yield* decodePresets(state.value), layer: state.layer };
  });

  const readModelOrder = Effect.fnUntraced(function* (layer?: SettingLayer) {
    const state = yield* Setting.inspect(ModelOrderSetting.id, layer);
    return { modelOrder: yield* decodeModelOrder(state.value), layer: state.layer };
  });

  yield* Command.handle(ListPresets, () =>
    Effect.all({
      presets: Effect.map(readPresets(), ({ presets }) => presets),
      modelOrder: Effect.map(readModelOrder(), ({ modelOrder }) => modelOrder),
    }).pipe(Effect.mapError(failure)),
  );

  yield* Command.handle(SavePreset, ({ id, name, instanceId, model, options, layer }, caller) =>
    Effect.andThen(
      exceptThreadAgent(caller),
      writing.withPermit(
        Effect.gen(function* () {
          const effective = yield* readPresets();
          const target = targetLayer(effective.layer, layer);
          const current = (yield* readPresets(target)).presets;
          const existingIndex = id === undefined ? -1 : current.findIndex((p) => p.id === id);
          if (existingIndex === -1 && current.length >= MAX_PRESETS) {
            return yield* Effect.fail(
              new Command.Failure({
                reason: `Cannot save more than ${MAX_PRESETS} model presets. Remove an existing preset first.`,
              }),
            );
          }
          const existing = existingIndex >= 0 ? current[existingIndex] : undefined;
          const presetId = id ?? generateId(new Set(current.map((preset) => preset.id)));
          const resolvedName =
            name === null ? undefined : name !== undefined ? name : existing?.name;
          const resolvedOptions = normalizeOptions(options);
          const preset: ModelPreset = {
            id: presetId,
            ...(resolvedName === undefined ? {} : { name: resolvedName }),
            instanceId,
            model,
            ...(resolvedOptions === undefined ? {} : { options: resolvedOptions }),
          };
          const next =
            existingIndex >= 0 ? current.with(existingIndex, preset) : [...current, preset];
          yield* Setting.set(ModelPresetsSetting.id, next, target);
          return { preset, presets: (yield* readPresets()).presets };
        }).pipe(
          Effect.mapError((error) => (error instanceof Command.Failure ? error : failure(error))),
        ),
      ),
    ),
  );

  yield* Command.handle(ReorderPresets, ({ ids, layer }, caller) =>
    Effect.andThen(
      exceptThreadAgent(caller),
      writing.withPermit(
        Effect.gen(function* () {
          const effective = yield* readPresets();
          const target = targetLayer(effective.layer, layer);
          const current = (yield* readPresets(target)).presets;
          const byId = new Map(current.map((preset) => [preset.id, preset] as const));
          const seen = new Set<string>();
          const reordered: Array<ModelPreset> = [];
          for (const id of ids) {
            if (seen.has(id)) {
              return yield* Effect.fail(
                new Command.Failure({
                  reason: `Duplicate preset id "${id}" in reorder request.`,
                }),
              );
            }
            const found = byId.get(id);
            if (found === undefined) {
              return yield* Effect.fail(
                new Command.Failure({
                  reason: `No model preset with id "${id}". List saved presets with \`un run threads.listPresets\`.`,
                }),
              );
            }
            seen.add(id);
            reordered.push(found);
          }
          if (reordered.length !== current.length) {
            const missing = current
              .filter((preset) => !seen.has(preset.id))
              .map((preset) => preset.id)
              .join(", ");
            return yield* Effect.fail(
              new Command.Failure({
                reason: `Reorder must include every saved preset id. Missing: ${missing}.`,
              }),
            );
          }
          yield* Setting.set(ModelPresetsSetting.id, reordered, target);
          return { presets: (yield* readPresets()).presets };
        }).pipe(
          Effect.mapError((error) => (error instanceof Command.Failure ? error : failure(error))),
        ),
      ),
    ),
  );

  yield* Command.handle(RemovePreset, ({ id, layer }, caller) =>
    Effect.andThen(
      exceptThreadAgent(caller),
      writing.withPermit(
        Effect.gen(function* () {
          const effective = yield* readPresets();
          const target = targetLayer(effective.layer, layer);
          const current = (yield* readPresets(target)).presets;
          const next = current.filter((preset) => preset.id !== id);
          if (next.length === current.length) {
            return yield* Effect.fail(
              new Command.Failure({
                reason: `No model preset with id "${id}". List saved presets with \`un run threads.listPresets\`.`,
              }),
            );
          }
          yield* Setting.set(ModelPresetsSetting.id, next, target);
          return { removed: true, presets: (yield* readPresets()).presets };
        }).pipe(
          Effect.mapError((error) => (error instanceof Command.Failure ? error : failure(error))),
        ),
      ),
    ),
  );

  yield* Command.handle(ResetPresets, ({ layer }, caller) =>
    Effect.andThen(
      exceptThreadAgent(caller),
      writing.withPermit(
        Effect.gen(function* () {
          const effective = yield* readPresets();
          const target = targetLayer(effective.layer, layer);
          yield* Setting.reset(ModelPresetsSetting.id, target);
          return { presets: (yield* readPresets()).presets };
        }).pipe(Effect.mapError(failure)),
      ),
    ),
  );

  yield* Command.handle(ReorderModels, ({ instanceId, modelOrder, layer }, caller) =>
    Effect.andThen(
      exceptThreadAgent(caller),
      writing.withPermit(
        Effect.gen(function* () {
          const effective = yield* readModelOrder();
          const target = targetLayer(effective.layer, layer);
          const current = (yield* readModelOrder(target)).modelOrder;
          const deduped = [...new Set(modelOrder)];
          const next: Record<string, ReadonlyArray<typeof TrimmedNonEmptyString.Type>> = {
            ...current,
          };
          if (deduped.length === 0) delete next[instanceId];
          else next[instanceId] = deduped;
          yield* Setting.set(ModelOrderSetting.id, next, target);
          const resolved = (yield* readModelOrder()).modelOrder;
          return { instanceId, modelOrder: resolved[instanceId] ?? [] };
        }).pipe(Effect.mapError(failure)),
      ),
    ),
  );
});
