import * as NodePath from "node:path";

import { Collection, Command, Extension, Extensions, KernelHome, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DEFAULT_SPACE, Space, SpaceDescription, SpaceId, SpaceName } from "./model.ts";
import * as SpaceRegistry from "./registry.ts";

const everyone = ["palette", "cli", "agent"] as const;

const List = Command.make("spaces.list", {
  title: "List spaces",
  description:
    "Every space on this machine, which one this kernel is serving, and which ones currently have a running kernel.",
  access: "read",
  expose: everyone,
  input: Schema.Struct({}),
  output: Schema.Struct({
    current: SpaceId,
    spaces: Schema.Array(Space),
  }),
});

const Current = Command.make("spaces.current", {
  title: "Current space",
  description: "The space this kernel is serving.",
  access: "read",
  expose: everyone,
  input: Schema.Struct({}),
  output: Schema.Struct({ space: Space }),
});

const Create = Command.make("spaces.create", {
  title: "Create a space",
  description:
    "Creates an isolated space with its own extensions, settings, secrets, store and threads. Start it with `un serve --space <id>`.",
  access: "admin",
  expose: everyone,
  input: Schema.Struct({
    id: SpaceId,
    name: Schema.optional(SpaceName),
    description: Schema.optional(SpaceDescription),
  }),
  output: Schema.Struct({ space: Space }),
});

const Update = Command.make("spaces.update", {
  title: "Update a space",
  description: "Changes a space's display name or description.",
  access: "admin",
  expose: everyone,
  input: Schema.Struct({
    id: SpaceId,
    name: Schema.optionalKey(SpaceName),
    description: Schema.optionalKey(SpaceDescription),
  }),
  output: Schema.Struct({ space: Space }),
});

const Remove = Command.make("spaces.remove", {
  title: "Remove a space",
  description:
    "Deletes a stopped non-default space and its folder. Refuses the default space, the current space, or any space with a running kernel.",
  access: "admin",
  expose: everyone,
  input: Schema.Struct({ id: SpaceId }),
  output: Schema.Struct({ removed: Schema.Boolean }),
});

const All = Stream.make("spaces.all", {
  title: "Spaces",
  description: "Every space on this machine: a snapshot, then each change.",
  input: Schema.Struct({}),
  item: Collection.Change(Space),
  access: "read",
});

const decodeSpaceId = Schema.decodeUnknownOption(SpaceId);
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const currentSpaceOf = (spaceExtensionsDir: string | undefined): SpaceId => {
  if (spaceExtensionsDir === undefined) return SpaceId.make(DEFAULT_SPACE);
  const candidate = NodePath.basename(NodePath.dirname(spaceExtensionsDir));
  const parsed = decodeSpaceId(candidate);
  return Option.isSome(parsed) ? parsed.value : SpaceId.make(DEFAULT_SPACE);
};

export default Extension.make({
  activate: Effect.gen(function* () {
    const home = yield* KernelHome;
    const extensions = yield* Extensions.Extensions;
    const spaceDir = extensions.sources.find(({ source }) => source === "space")?.directory;
    const currentSpace = currentSpaceOf(spaceDir);
    const registry = yield* SpaceRegistry.make({ home: home.path, currentSpace });

    yield* Command.handle(List, () =>
      registry.list.pipe(
        Effect.map((spaces) => ({ current: currentSpace, spaces })),
        Effect.mapError(explain),
      ),
    );
    yield* Command.handle(Current, () =>
      registry.current.pipe(
        Effect.map((space) => ({ space })),
        Effect.mapError(explain),
      ),
    );
    yield* Command.handle(Create, (input) =>
      registry.create(input).pipe(
        Effect.map((space) => ({ space })),
        Effect.mapError(explain),
      ),
    );
    yield* Command.handle(Update, (input) =>
      registry.update(input).pipe(
        Effect.map((space) => ({ space })),
        Effect.mapError(explain),
      ),
    );
    yield* Command.handle(Remove, ({ id }) => registry.remove(id).pipe(Effect.mapError(explain)));
    yield* Stream.handle(All, () => registry.watch);
  }),
});
