import { Collection } from "@unblock/sdk";
import * as Schema from "effect/Schema";

import { Kind, Reason, State } from "./source.ts";

const Time = Schema.NullOr(Schema.String);

export const Item = Schema.Struct({
  /** `<source>:<account>:<pr|issue>:<repository>#<number>`. */
  id: Schema.String,
  /** The extension that read it and the account it was read as. */
  source: Schema.String,
  account: Schema.String,
  kind: Kind,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  project: Schema.NullOr(Schema.String),
  repository: Schema.String,
  state: State,
  reason: Reason,
  updatedAt: Schema.String,
  seenAt: Time,
  snoozedUntil: Time,
  doneAt: Time,
  /** When its source stopped listing it; only a done or snoozed item is kept then. */
  goneAt: Time,
});
export type Item = typeof Item.Type;

export const ListedItem = Schema.Struct({ ...Item.fields, ref: Schema.String });
export type ListedItem = typeof ListedItem.Type;

export const listed = (item: Item): ListedItem => ({
  ...item,
  ref: `${item.repository.split("/").at(-1) ?? item.repository}#${item.number}`,
});

/** One account of one source, as last read. */
export const SourceStatus = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  account: Schema.String,
  /** When its items were last read. */
  readAt: Time,
  /** Why the last read failed; its items stay as they were. */
  error: Schema.NullOr(Schema.String),
  triedAt: Schema.String,
  /** The repositories the last read could not read, and why; their items stay as they were. */
  unread: Schema.optional(
    Schema.Array(Schema.Struct({ repository: Schema.String, error: Schema.String })),
  ),
});
export type SourceStatus = typeof SourceStatus.Type;

export const Items = Collection.make("items", { schema: Item, key: "id", indexes: ["source"] });
export const Sources = Collection.make("sources", { schema: SourceStatus, key: "id" });

/** The most items a space keeps: gone ones go first, oldest first, then the least recently updated. */
export const MAX_ITEMS = 500;
