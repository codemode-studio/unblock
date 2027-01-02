import * as Schema from "effect/Schema";

export const DEFAULT_SPACE = "default";

export const SpaceId = Schema.String.check(
  Schema.isPattern(/^[a-z](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
).pipe(Schema.brand("SpaceId"));
export type SpaceId = typeof SpaceId.Type;

export const SpaceName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
);

export const SpaceDescription = Schema.String.check(Schema.isMaxLength(500));

export const SpaceColor = Schema.Literals([
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "cyan",
  "blue",
  "purple",
  "pink",
]);
export type SpaceColor = typeof SpaceColor.Type;

export const StoredSpace = Schema.Struct({
  id: SpaceId,
  name: SpaceName,
  description: SpaceDescription,
  color: Schema.optionalKey(SpaceColor),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type StoredSpace = typeof StoredSpace.Type;

export const SpaceRegistryFile = Schema.Struct({
  version: Schema.Literal(1),
  spaces: Schema.Array(StoredSpace),
});
export type SpaceRegistryFile = typeof SpaceRegistryFile.Type;

export const Space = Schema.Struct({
  id: SpaceId,
  name: SpaceName,
  description: SpaceDescription,
  color: Schema.optionalKey(SpaceColor),
  path: Schema.String,
  current: Schema.Boolean,
  running: Schema.Boolean,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type Space = typeof Space.Type;

export const defaultNameFor = (id: string) => {
  if (id === DEFAULT_SPACE) return "Default";
  const words = id
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`);
  return words.join(" ") || "Space";
};
