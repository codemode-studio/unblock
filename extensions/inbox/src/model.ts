import { Collection } from "@unblock/sdk";
import * as Schema from "effect/Schema";

import { Author, Checks, Kind, Reason, State } from "./source.ts";

const Time = Schema.NullOr(Schema.String);

export const Status = Schema.Literals(["active", "snoozed", "done"]);
export type Status = typeof Status.Type;

export const Item = Schema.Struct({
  id: Schema.String,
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
  goneAt: Time,
  author: Schema.optional(Author),
  additions: Schema.optional(Schema.Int),
  deletions: Schema.optional(Schema.Int),
  checks: Schema.optional(Checks),
  facets: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  ranks: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
});
export type Item = typeof Item.Type;

export const ListedItem = Schema.Struct({
  ...Item.fields,
  ref: Schema.String,
  threadId: Schema.optional(Schema.String),
});
export type ListedItem = typeof ListedItem.Type;

export const listed = (item: Item, threadId?: string): ListedItem => ({
  ...item,
  ref: `${item.repository.split("/").at(-1) ?? item.repository}#${item.number}`,
  ...(threadId === undefined ? {} : { threadId }),
});

export const SourceStatus = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  account: Schema.String,
  readAt: Time,
  error: Schema.NullOr(Schema.String),
  triedAt: Schema.String,
  unread: Schema.optional(
    Schema.Array(Schema.Struct({ repository: Schema.String, error: Schema.String })),
  ),
});
export type SourceStatus = typeof SourceStatus.Type;

export const Items = Collection.make("items", { schema: Item, key: "id", indexes: ["source"] });
export const Sources = Collection.make("sources", { schema: SourceStatus, key: "id" });

export const MAX_ITEMS = 500;
