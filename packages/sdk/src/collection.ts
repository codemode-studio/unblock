import * as Schema from "effect/Schema";

type StringKeys<Document> = {
  [K in keyof Document]-?: Document[K] extends string ? K : never;
}[keyof Document] &
  string;

/**
 * A typed set of documents an extension keeps, keyed by one string field.
 * Only the `indexes` fields can be queried. `version` is recorded with each
 * document so a later Schema can decode what an older one wrote.
 */
export interface Collection<Document, Key extends keyof Document, Index extends keyof Document> {
  readonly name: string;
  readonly schema: Schema.Codec<Document, unknown>;
  readonly key: Key;
  readonly indexes: ReadonlyArray<Index>;
  readonly version: number;
}

export const make = <
  Document,
  const Key extends StringKeys<Document>,
  const Index extends keyof Document & string = never,
>(
  name: string,
  options: {
    readonly schema: Schema.Codec<Document, unknown>;
    readonly key: Key;
    readonly indexes?: ReadonlyArray<Index>;
    readonly version?: number;
  },
): Collection<Document, Key, Index> => ({
  name,
  schema: options.schema,
  key: options.key,
  indexes: options.indexes ?? [],
  version: options.version ?? 1,
});

/** What `watch` sends: the matching documents once, then each change to them. */
export type Change<Document> =
  | { readonly _tag: "Snapshot"; readonly documents: ReadonlyArray<Document> }
  | { readonly _tag: "Put"; readonly document: Document }
  | { readonly _tag: "Deleted"; readonly key: string };

/** The Schema of a collection's changes, for a stream that serves `watch`. */
export const Change = <Document>(schema: Schema.Codec<Document, unknown>) =>
  Schema.Union([
    Schema.TaggedStruct("Snapshot", { documents: Schema.Array(schema) }),
    Schema.TaggedStruct("Put", { document: schema }),
    Schema.TaggedStruct("Deleted", { key: Schema.String }),
  ]);
