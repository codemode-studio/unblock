import { Theme as ThemeSchema } from "@ade/contracts/theme";
import { Command, Extension, Theme } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { dark } from "./dark.ts";

const List = Command.make("themes.list", {
  title: "List themes",
  input: Schema.Struct({}),
  output: Schema.Array(ThemeSchema),
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Theme.provide(dark);
    yield* Command.handle(List, () =>
      Effect.map(Theme.all, (themes) => themes.map((theme) => theme.descriptor)),
    );
  }),
});
