import * as NodePath from "node:path";

import * as Folders from "@unblock/extension-git/Folders";
import { Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Known = Setting.make("git-folders.folders", {
  title: "Folders",
  schema: Schema.Array(Folders.Folder),
  default: [],
});

const Running = Setting.make("git-folders.running", {
  title: "Work running in a folder",
  schema: Schema.Array(Schema.Struct({ folder: Schema.String, ...Folders.Work.fields })),
  default: [],
});

const within = (folder: string, checkout: string) =>
  folder === checkout || folder.startsWith(checkout + NodePath.sep);

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Known);
    yield* Setting.declare(Running);
    const settings = yield* Setting.Settings;
    const read = <A>(setting: Setting.Setting<ReadonlyArray<A>>) =>
      Setting.get(setting).pipe(
        Effect.provideService(Setting.Settings, settings),
        Effect.orElseSucceed((): ReadonlyArray<A> => []),
      );
    yield* ExtensionPoint.contribute(Folders.point, {
      descriptor: { title: "Test folders" },
      implementation: {
        folders: read(Known),
        running: (checkout) =>
          Effect.map(read(Running), (work) =>
            work
              .filter(({ folder }) => within(folder, checkout))
              .map(({ thread, title }) => ({ thread, title })),
          ),
        heldTo: (caller) =>
          Effect.map(read(Running), (work) => {
            const own = work.filter(({ thread }) => thread === caller.thread);
            return own.length === 0 ? undefined : own.map(({ folder }) => folder);
          }),
      },
    });
  }),
});
