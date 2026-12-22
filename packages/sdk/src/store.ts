import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import type { Change, Collection } from "./collection.ts";
import type { Sequenced } from "./stream.ts";

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export type Where = Readonly<Record<string, string | number>>;

/**
 * The kernel's store, as one extension sees it: every name is inside that
 * extension's own namespace. Documents cross it as JSON.
 */
export class Storage extends Context.Service<
  Storage,
  {
    readonly declare: (
      collection: string,
      indexes: ReadonlyArray<string>,
    ) => Effect.Effect<void, StoreError>;
    readonly get: (collection: string, key: string) => Effect.Effect<unknown, StoreError>;
    readonly put: (
      collection: string,
      key: string,
      version: number,
      document: unknown,
    ) => Effect.Effect<void, StoreError>;
    readonly delete: (collection: string, key: string) => Effect.Effect<void, StoreError>;
    readonly query: (
      collection: string,
      where: Where,
    ) => Effect.Effect<ReadonlyArray<unknown>, StoreError>;
    readonly watch: (
      collection: string,
      where: Where,
      after: number | undefined,
      changesOnly?: boolean,
    ) => EffectStream.Stream<Sequenced<Change<unknown>>, StoreError>;
    readonly getValue: (key: string) => Effect.Effect<unknown, StoreError>;
    readonly setValue: (key: string, value: unknown) => Effect.Effect<void, StoreError>;
    readonly deleteValue: (key: string) => Effect.Effect<void, StoreError>;
  }
>()("unblock/sdk/Storage") {}

export type WhereOf<Document, Index extends keyof Document> = {
  readonly [K in Index]?: Extract<Document[K], string | number>;
};

const definedOnly = (where: object): Where =>
  Object.fromEntries(Object.entries(where).filter(([, value]) => value !== undefined));

const codec = <A>(schema: Schema.Codec<A, unknown>, name: string) => {
  const json = Schema.toCodecJson(schema);
  const decode = Schema.decodeUnknownEffect(json);
  return {
    encode: (value: A) => Effect.orDie(Schema.encodeUnknownEffect(json)(value)),
    decode: (value: unknown) =>
      decode(value).pipe(
        Effect.mapError(
          (error) =>
            new StoreError({
              reason: `A stored value in ${name} does not match its Schema: ${error.message}`,
            }),
        ),
      ),
  };
};

/** Opens one of this extension's collections, creating it the first time. */
export const collection = Effect.fnUntraced(function* <
  Document,
  Key extends keyof Document,
  Index extends keyof Document,
>(definition: Collection<Document, Key, Index>) {
  const storage = yield* Storage;
  const { name, key, version } = definition;
  yield* storage.declare(name, definition.indexes.map(String));
  const { encode, decode } = codec(definition.schema, name);
  const decodeAll = (documents: ReadonlyArray<unknown>) => Effect.forEach(documents, decode);

  return {
    get: (id: string) =>
      Effect.flatMap(storage.get(name, id), (stored) =>
        stored === undefined ? Effect.succeedNone : Effect.map(decode(stored), Option.some),
      ),
    put: (document: Document) =>
      Effect.flatMap(encode(document), (encoded) =>
        storage.put(name, String(document[key]), version, encoded),
      ),
    delete: (id: string) => storage.delete(name, id),
    query: (where: WhereOf<Document, Index> = {}) =>
      Effect.flatMap(storage.query(name, definedOnly(where)), decodeAll),
    watch: (
      options: {
        readonly where?: WhereOf<Document, Index>;
        readonly after?: number;
        /** Leaves every snapshot empty, and the stored documents unread. */
        readonly changesOnly?: boolean;
      } = {},
    ) =>
      storage
        .watch(name, definedOnly(options.where ?? {}), options.after, options.changesOnly)
        .pipe(
          EffectStream.mapEffect(
            ({ sequence, item }): Effect.Effect<Sequenced<Change<Document>>, StoreError> => {
              switch (item._tag) {
                case "Snapshot":
                  return Effect.map(decodeAll(item.documents), (documents) => ({
                    sequence,
                    item: { _tag: "Snapshot", documents },
                  }));
                case "Put":
                  return Effect.map(decode(item.document), (document) => ({
                    sequence,
                    item: { _tag: "Put", document },
                  }));
                case "Deleted":
                  return Effect.succeed({ sequence, item });
              }
            },
          ),
        ),
  };
});

/** One typed value in this extension's key-value store. */
export const value = Effect.fnUntraced(function* <A>(
  key: string,
  schema: Schema.Codec<A, unknown>,
) {
  const storage = yield* Storage;
  const { encode, decode } = codec(schema, key);
  return {
    get: Effect.flatMap(storage.getValue(key), (stored) =>
      stored === undefined ? Effect.succeedNone : Effect.map(decode(stored), Option.some),
    ),
    set: (next: A) => Effect.flatMap(encode(next), (encoded) => storage.setValue(key, encoded)),
    delete: storage.deleteValue(key),
  };
});
