import { Appearance, ResolvedTheme, Theme as ThemeSchema, ThemeId } from "@unblock/contracts/theme";
import { Command, Extension, Setting, Theme } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { dark } from "./dark.ts";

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

class ThemeNotFound extends Schema.TaggedError<ThemeNotFound>()("ThemeNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return `No theme named ${this.id}. List the themes with \`un run themes.list\`.`;
  }
}

const Selected = Setting.make("themes.selected", {
  title: "Theme",
  description: "The theme for each appearance. Pin one by choosing it for both.",
  schema: Schema.Struct({ light: ThemeId, dark: ThemeId }),
  default: { light: dark.id, dark: dark.id },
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
        placeholder: "dark",
        mono: true,
        required: true,
      },
      {
        key: "dark",
        labelKey: "setting.selected.field.dark",
        type: "string",
        placeholder: "dark",
        mono: true,
        required: true,
      },
    ],
    summary: { mode: "pair", keys: ["light", "dark"], titleCase: true },
  },
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "themes",
      titleKey: "page.themes.title",
      icon: "theme",
      order: 20,
      scopes: ["user", "space"],
    });
    yield* Setting.declare(Selected);
    yield* Theme.provide(dark);
    yield* Command.handle(List, () =>
      Effect.map(Theme.all, (themes) => themes.map((theme) => theme.descriptor)),
    );
    yield* Command.handle(Resolve, ({ id, appearance }) =>
      Effect.gen(function* () {
        const themes = yield* Theme.all;
        const theme = themes.find((contribution) => contribution.descriptor.id === id)?.descriptor;
        if (theme === undefined) return yield* new ThemeNotFound({ id });
        return yield* Effect.fromResult(Theme.resolve(theme, appearance, dark));
      }).pipe(Effect.mapError(failure)),
    );
  }),
});
