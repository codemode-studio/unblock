import { Appearance, ResolvedTheme, Theme as ThemeSchema, ThemeId } from "@unblock/contracts/theme";
import { Command, Extension, Setting, Stream, Theme } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import { dark } from "./dark.ts";
import * as Omarchy from "./omarchy.ts";
import {
  dawn,
  forest,
  graphite,
  midnight,
  unblock,
  opencode,
  mocha,
  frappe,
  macchiato,
} from "./palettes.ts";

const List = Command.make("themes.list", {
  title: "List themes",
  input: Schema.Struct({}),
  output: Schema.Array(ThemeSchema),
  access: "read",
  expose: ["palette", "cli", "agent"],
});

const Resolve = Command.make("themes.resolve", {
  title: "Resolve a theme",
  description: "A value for every color token, font and radius of a theme in one appearance.",
  input: Schema.Struct({ id: ThemeId, appearance: Appearance }),
  output: ResolvedTheme,
  access: "read",
  expose: ["palette", "cli", "agent"],
});

const Resolved = Stream.make("themes.resolved", {
  title: "A resolved theme and its changes",
  description:
    "What themes.resolve answers, again each time the theme changes. The default theme while this one is not installed.",
  input: Schema.Struct({ id: ThemeId, appearance: Appearance }),
  item: ResolvedTheme,
  access: "read",
});

class ThemeNotFound extends Schema.TaggedError<ThemeNotFound>()("ThemeNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return `No theme named ${this.id}. List the themes with \`un run themes.list\`.`;
  }
}

const family = Schema.optionalKey(
  Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
);
const fontSize = (base: number) =>
  Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: base - 2, maximum: base + 2 })));

const Selected = Setting.make("themes.selected", {
  title: "Theme",
  description: "Color scheme, light and dark themes, and fonts.",
  sync: true,
  schema: Schema.Struct({
    sans: family,
    mono: family,
    sansSize: fontSize(14),
    monoSize: fontSize(13),
    light: ThemeId,
    dark: ThemeId,
    scheme: Schema.optionalKey(Schema.Literals(["system", "light", "dark"])),
  }),
  default: { light: unblock.id, dark: unblock.id },
  ui: {
    page: "themes",
    sectionKey: "section.appearance",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.selected.label",
    control: "fields",
    fields: [
      {
        key: "light",
        labelKey: "setting.selected.field.light",
        type: "string",
        placeholder: unblock.id,
        mono: true,
        required: true,
      },
      {
        key: "dark",
        labelKey: "setting.selected.field.dark",
        type: "string",
        placeholder: unblock.id,
        mono: true,
        required: true,
      },
    ],
    summary: { mode: "pair", keys: ["light", "dark"], titleCase: true },
  },
});

const retired = new Set<string>(["themes.harbor", "themes.paper-light", "themes.dark"]);

const find = (themes: Effect.Success<typeof Theme.all>, id: ThemeId) => {
  const current = retired.has(id) ? unblock.id : id;
  return themes.find((contribution) => contribution.descriptor.id === current)?.descriptor;
};

/** A theme that is replaced, or read from the desktop at the start, is missing for a moment. */
const REPLACED_WITHIN = "1 second";

const same = Schema.toEquivalence(ResolvedTheme);

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "themes",
      view: "themes.settings",
      titleKey: "page.themes.title",
      icon: "palette",
      order: 20,
      scopes: ["user", "space"],
    });
    yield* Setting.declare(Selected);
    for (const theme of [
      unblock,
      graphite,
      forest,
      dawn,
      midnight,
      opencode,
      mocha,
      frappe,
      macchiato,
    ]) {
      yield* Theme.provide(theme);
    }
    yield* Command.handle(List, () =>
      Effect.map(Theme.all, (themes) => themes.map((theme) => theme.descriptor)),
    );
    yield* Command.handle(Resolve, ({ id, appearance }) =>
      Effect.gen(function* () {
        const theme = find(yield* Theme.all, id);
        if (theme === undefined) return yield* new ThemeNotFound({ id });
        return yield* Effect.fromResult(Theme.resolve(theme, appearance, dark));
      }).pipe(Effect.mapError(failure)),
    );
    yield* Stream.handle(Resolved, ({ id, appearance }) =>
      Theme.changes.pipe(
        EffectStream.map((themes) => find(themes, id)),
        EffectStream.switchMap((theme) =>
          EffectStream.fromEffect(
            theme === undefined
              ? Effect.as(Effect.sleep(REPLACED_WITHIN), unblock)
              : Effect.succeed(theme),
          ),
        ),
        EffectStream.mapEffect((theme) =>
          Effect.fromResult(Theme.resolve(theme, appearance, dark)),
        ),
        EffectStream.changesWith(same),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
    yield* Omarchy.themes.pipe(
      EffectStream.switchMap((theme) =>
        EffectStream.unwrap(Effect.as(Theme.provide(theme), EffectStream.never)),
      ),
      EffectStream.runDrain,
      Effect.forkScoped,
    );
  }),
});
