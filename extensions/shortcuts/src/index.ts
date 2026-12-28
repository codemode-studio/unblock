import type { Caller } from "@unblock/contracts/caller";
import { SettingLayer, type SettingsEvent } from "@unblock/contracts/setting";
import { Command, Extension, ExtensionContext, I18n, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Bindings from "./bindings.ts";

const Rules = Setting.make("shortcuts.rules", {
  title: "Keyboard shortcut rules",
  description:
    "Rules saved over the default shortcuts, each a key, a command and an optional condition. A command with a rule here no longer answers to its defaults.",
  sync: true,
  schema: Bindings.StoredRules,
  default: [],
  ui: { page: "shortcuts", hidden: true },
});

const LayerInput = Schema.optional(SettingLayer);

const List = Command.make("shortcuts.list", {
  title: "List keyboard shortcuts",
  description:
    "Every shortcut in force, default or saved, with the commands it collides with, and the commands that take one.",
  input: Schema.Struct({ layer: Schema.optionalKey(Schema.Literal("user")) }),
  output: Bindings.Snapshot,
  access: "read",
  expose: ["palette", "cli", "agent"],
});

const SetShortcut = Command.make("shortcuts.set", {
  title: "Set a keyboard shortcut",
  description:
    "Binds a key such as mod+shift+k to a command, beside its other keys, in place of the one in replace or, with only, in place of them all. A condition such as !terminalFocus limits where it applies. Saved in the layer the rules are in, the user's by default.",
  input: Schema.Struct({
    command: Schema.String,
    key: Schema.String,
    when: Schema.optional(Schema.String),
    replace: Schema.optional(
      Schema.Struct({ key: Schema.String, when: Schema.optional(Schema.String) }),
    ),
    only: Schema.optional(Schema.Boolean),
    layer: LayerInput,
  }),
  output: Bindings.Snapshot,
  access: "write",
  expose: ["palette", "cli", "agent"],
});

const Remove = Command.make("shortcuts.remove", {
  title: "Remove a keyboard shortcut",
  description:
    "Takes one key away from a command, or all of them without a key. A command left without keys stays unassigned until it is reset.",
  input: Schema.Struct({
    command: Schema.String,
    key: Schema.optional(Schema.String),
    when: Schema.optional(Schema.String),
    layer: LayerInput,
  }),
  output: Bindings.Snapshot,
  access: "write",
  expose: ["palette", "cli", "agent"],
});

const Reset = Command.make("shortcuts.reset", {
  title: "Reset keyboard shortcuts",
  description:
    "Forgets the saved rules of a command, so it answers to its default keys again. Without a command, forgets every saved rule.",
  input: Schema.Struct({ command: Schema.optional(Schema.String), layer: LayerInput }),
  output: Bindings.Snapshot,
  access: "write",
  expose: ["cli", "agent"],
});

const Changes = Stream.make("shortcuts.bindings", {
  title: "Keyboard shortcuts and their changes",
  description: "What shortcuts.list answers, again each time a rule changes.",
  input: Schema.Struct({}),
  item: Bindings.Snapshot,
  access: "read",
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const decodeRules = Schema.decodeUnknownEffect(Schema.toCodecJson(Bindings.StoredRules));

const exceptThreadAgent = (caller: Caller) =>
  caller.thread === undefined
    ? Effect.void
    : Effect.fail(
        new Command.Failure({
          reason:
            "A thread's agent can read keyboard shortcuts but not change them. Ask the person to change it in Settings or with `un run`.",
        }),
      );

const rulesOf = (event: SettingsEvent) =>
  event._tag === "Changed"
    ? event.setting.id === Rules.id
      ? [event.setting.value]
      : []
    : event.settings.flatMap((setting) => (setting.id === Rules.id ? [setting.value] : []));

export default Extension.make({
  activate: Effect.gen(function* () {
    const { locales } = yield* ExtensionContext;
    const options = {
      mac: process.platform === "darwin",
      text: (key: string, number?: number) =>
        I18n.format(locales, key, number === undefined ? {} : { params: { number } }),
    };
    const writing = yield* Semaphore.make(1);

    yield* Setting.declarePage({
      id: "shortcuts",
      titleKey: "page.shortcuts.title",
      icon: "keyboard",
      order: 30,
      scopes: ["user", "space"],
      view: "shortcuts.page",
      keywords: ["keybindings", "keys", "hotkeys"],
    });
    yield* Setting.declare(Rules);

    const savedIn = Effect.fnUntraced(function* (layer?: SettingLayer) {
      const state = yield* Setting.inspect(Rules.id, layer);
      return { rules: yield* decodeRules(state.value), layer: state.layer };
    });
    const saved = savedIn();

    const change = <E extends { readonly message: string }>(
      caller: Caller,
      layer: SettingLayer | undefined,
      edit: (
        rules: ReadonlyArray<Bindings.StoredRule>,
      ) => Effect.Effect<ReadonlyArray<Bindings.StoredRule>, E>,
      resetAll = false,
    ) =>
      Effect.andThen(
        exceptThreadAgent(caller),
        writing.withPermit(
          Effect.gen(function* () {
            const inForce = yield* saved;
            const target = layer ?? (inForce.layer === "default" ? "user" : inForce.layer);
            const base = target === "space" ? inForce : yield* savedIn(target);
            const rules = yield* edit(base.rules);
            const masksInherited =
              rules.length === 0 &&
              target === "space" &&
              !resetAll &&
              (yield* savedIn("user")).rules.length > 0;
            if (rules.length || masksInherited) yield* Setting.set(Rules.id, rules, target);
            else yield* Setting.reset(Rules.id, target);
            return Bindings.snapshot((yield* saved).rules, options);
          }).pipe(Effect.mapError(failure)),
        ),
      );

    yield* Command.handle(List, ({ layer }) =>
      Effect.map(savedIn(layer), ({ rules }) => Bindings.snapshot(rules, options)).pipe(
        Effect.mapError(failure),
      ),
    );
    yield* Command.handle(SetShortcut, ({ layer, ...input }, caller) =>
      change(caller, layer, (rules) => Bindings.set(rules, input)),
    );
    yield* Command.handle(Remove, ({ layer, ...input }, caller) =>
      change(caller, layer, (rules) => Bindings.remove(rules, input)),
    );
    yield* Command.handle(Reset, ({ layer, command }, caller) =>
      change(caller, layer, (rules) => Bindings.reset(rules, command), command === undefined),
    );
    yield* Stream.handle(Changes, () =>
      EffectStream.unwrap(Setting.changes()).pipe(
        EffectStream.flatMap((event) => EffectStream.fromIterable(rulesOf(event.item))),
        EffectStream.mapEffect((value) =>
          Effect.map(
            Effect.orElseSucceed(decodeRules(value), (): ReadonlyArray<Bindings.StoredRule> => []),
            (rules) => Bindings.snapshot(rules, options),
          ),
        ),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
  }),
});
