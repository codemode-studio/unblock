import { Theme as ThemeSchema, ThemeId } from "@unblock/contracts/theme";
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

const Selected = Setting.make("themes.selected", {
  title: "Theme",
  description: "The theme for each appearance. Pin one by choosing it for both.",
  schema: Schema.Struct({ light: ThemeId, dark: ThemeId }),
  default: { light: dark.id, dark: dark.id },
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Selected);
    yield* Theme.provide(dark);
    yield* Command.handle(List, () =>
      Effect.map(Theme.all, (themes) => themes.map((theme) => theme.descriptor)),
    );
  }),
});
