import {
  SettingLayer,
  SettingsEvent,
  SettingState,
  SettingsUiSnapshot,
} from "@unblock/contracts/setting";
import { Command, Extension, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

const Id = Schema.Struct({ id: Schema.String });

const List = Command.make("settings.list", {
  title: "List settings",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Array(SettingState),
});

const Ui = Command.make("settings.ui", {
  title: "List Settings pages and sections",
  access: "read",
  expose: ["palette", "cli"],
  input: Schema.Struct({}),
  output: SettingsUiSnapshot,
});

const Get = Command.make("settings.get", {
  title: "Show a setting",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Id,
  output: SettingState,
});

const SetValue = Command.make("settings.set", {
  title: "Change a setting",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  description: "Saves the value in the user's settings, or in the space's with layer: space.",
  input: Schema.Struct({
    id: Schema.String,
    value: Schema.Unknown,
    layer: Schema.optional(SettingLayer),
  }),
  output: SettingState,
});

const Reset = Command.make("settings.reset", {
  title: "Reset a setting",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  description:
    "Removes the value saved in the user's settings, or in the space's with layer: space.",
  input: Schema.Struct({ id: Schema.String, layer: Schema.optional(SettingLayer) }),
  output: SettingState,
});

const Changes = Stream.make("settings.changes", {
  title: "Settings and their changes",
  input: Schema.Struct({}),
  item: SettingsEvent,
  access: "read",
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "general",
      titleKey: "page.general.title",
      icon: "settings",
      order: 10,
      scopes: ["user", "space", "machine"],
    });
    yield* Command.handle(List, () => Effect.mapError(Setting.list, failure));
    yield* Command.handle(Ui, () => Effect.mapError(Setting.ui, failure));
    yield* Command.handle(Get, ({ id }) => Effect.mapError(Setting.inspect(id), failure));
    yield* Command.handle(SetValue, ({ id, value, layer }) =>
      Effect.mapError(Setting.set(id, value, layer ?? "user"), failure),
    );
    yield* Command.handle(Reset, ({ id, layer }) =>
      Effect.mapError(Setting.reset(id, layer ?? "user"), failure),
    );
    yield* Stream.handle(Changes, (_, { after }) => EffectStream.unwrap(Setting.changes(after)));
  }),
});
