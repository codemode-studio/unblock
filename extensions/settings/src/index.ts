import type { Caller } from "@unblock/contracts/caller";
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

const DeveloperTools = Setting.make("settings.developerTools", {
  title: "Show developer tools",
  description: "Show performance and kernel diagnostics in the sidebar.",
  sync: true,
  schema: Schema.Boolean,
  default: process.env.UNBLOCK_TEST_KERNEL === "1",
  ui: {
    page: "general",
    sectionKey: "section.developer",
    sectionOrder: 100,
    order: 10,
    scopes: ["user"],
    labelKey: "setting.developerTools.label",
    control: "switch",
  },
});

const UpdateTrack = Setting.make("settings.updateTrack", {
  title: "Update track",
  description: "Choose stable releases or nightly builds for desktop updates.",
  schema: Schema.Literals(["stable", "nightly"]),
  default: "stable",
  ui: {
    page: "about",
    scopes: ["user"],
    labelKey: "setting.updateTrack.label",
    control: "segmented",
    options: [
      { value: "stable", labelKey: "setting.updateTrack.stable" },
      { value: "nightly", labelKey: "setting.updateTrack.nightly" },
    ],
  },
});

const List = Command.make("settings.list", {
  title: "List settings",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ layer: Schema.optional(Schema.Literal("user")) }),
  output: Schema.Array(SettingState),
});

const Ui = Command.make("settings.ui", {
  title: "List Settings pages and sections",
  access: "read",
  expose: ["palette", "cli", "link"],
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
  description: "Saves a shared value or a space override (layer=space).",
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
  description: "Clears a shared value or a space override (layer=space).",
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

const exceptThreadAgent = (caller: Caller) =>
  caller.thread === undefined
    ? Effect.void
    : Effect.fail(
        new Command.Failure({
          reason:
            "A thread's agent can read settings but not change them. Ask the person to change it in Settings or with `un run`.",
        }),
      );

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "general",
      titleKey: "page.general.title",
      icon: "settings",
      order: 10,
      scopes: ["user", "space", "machine"],
    });
    yield* Setting.declarePage({
      id: "about",
      titleKey: "page.about.title",
      icon: "info",
      view: "settings.about",
      scopes: ["user"],
      keywords: ["version", "kernel", "mcp", "health", "extensions", "licenses", "legal"],
    });
    yield* Setting.declare(DeveloperTools);
    yield* Setting.declare(UpdateTrack);
    yield* Command.handle(List, ({ layer }) =>
      Setting.list.pipe(
        Effect.flatMap((items) =>
          layer === "user"
            ? Effect.forEach(items, (item) =>
                item.layer === "space" ? Setting.inspect(item.id, layer) : Effect.succeed(item),
              )
            : Effect.succeed(items),
        ),
        Effect.mapError(failure),
      ),
    );
    yield* Command.handle(Ui, () => Effect.mapError(Setting.ui, failure));
    yield* Command.handle(Get, ({ id }) => Effect.mapError(Setting.inspect(id), failure));
    yield* Command.handle(SetValue, ({ id, value, layer }, caller) =>
      Effect.andThen(
        exceptThreadAgent(caller),
        Effect.mapError(Setting.set(id, value, layer ?? "user"), failure),
      ),
    );
    yield* Command.handle(Reset, ({ id, layer }, caller) =>
      Effect.andThen(
        exceptThreadAgent(caller),
        Effect.mapError(Setting.reset(id, layer ?? "user"), failure),
      ),
    );
    yield* Stream.handle(Changes, (_, { after }) => EffectStream.unwrap(Setting.changes(after)));
  }),
});
