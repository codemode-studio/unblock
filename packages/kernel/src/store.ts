import type { ExtensionId } from "@unblock/contracts/extension";
import { type Collection, Store as SdkStore, type Stream } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Feeds from "./feeds.ts";

type Storage = SdkStore.Storage["Service"];
type Item = Stream.Sequenced<Collection.Change<unknown>>;

interface DocumentChange {
  readonly extensionId: ExtensionId;
  readonly collection: string;
  readonly key: string;
  readonly sequence: number;
  readonly before: unknown;
  readonly after: unknown;
}

export class Store extends Context.Service<
  Store,
  { readonly forExtension: (id: ExtensionId) => Storage }
>()("unblock/kernel/Store") {}

const NAME = /^[a-z][a-zA-Z0-9-]*$/;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;

const matches = (document: unknown, where: SdkStore.Where) =>
  Object.entries(where).every(
    ([field, value]) => Predicate.hasProperty(document, field) && document[field] === value,
  );

const snapshotItem = (snapshot: {
  readonly documents: ReadonlyArray<unknown>;
  readonly sequence: number;
}): Item => ({
  sequence: snapshot.sequence,
  item: { _tag: "Snapshot", documents: snapshot.documents },
});

const fail = (reason: string) => Effect.fail(new SdkStore.StoreError({ reason }));

const toStoreError = (error: unknown) =>
  error instanceof SdkStore.StoreError
    ? error
    : new SdkStore.StoreError({
        reason: `The store failed: ${error instanceof Error ? error.message : String(error)}`,
      });

const storeError = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  Effect.mapError(effect, toStoreError);

const checkName = (collection: string) =>
  NAME.test(collection)
    ? Effect.void
    : fail(`A collection's name must look like "runs", not "${collection}".`);

/** A store that keeps nothing beyond its own life, for an activation tried apart from the live one. */
export const memory = (): Storage => {
  const collections = new Map<string, Map<string, unknown>>();
  const values = new Map<string, unknown>();
  const documents = (collection: string) => {
    const existing = collections.get(collection);
    if (existing !== undefined) return existing;
    const created = new Map<string, unknown>();
    collections.set(collection, created);
    return created;
  };
  const query = (collection: string, where: SdkStore.Where) =>
    Effect.sync(() =>
      [...documents(collection)]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([, document]) => document)
        .filter((document) => matches(document, where)),
    );
  return {
    declare: (collection) => checkName(collection),
    get: (collection, key) => Effect.sync(() => documents(collection).get(key)),
    put: (collection, key, _version, document) =>
      Effect.sync(() => void documents(collection).set(key, document)),
    delete: (collection, key) => Effect.sync(() => void documents(collection).delete(key)),
    query,
    watch: (collection, where, _after, changesOnly) =>
      EffectStream.concat(
        EffectStream.fromEffect(
          Effect.map(
            changesOnly ? Effect.succeed([]) : query(collection, where),
            (snapshot): Item => ({
              sequence: 0,
              item: { _tag: "Snapshot", documents: snapshot },
            }),
          ),
        ),
        EffectStream.never,
      ),
    getValue: (key) => Effect.sync(() => values.get(key)),
    setValue: (key, value) => Effect.sync(() => void values.set(key, value)),
    deleteValue: (key) => Effect.sync(() => void values.delete(key)),
  };
};

const watchKey = (extensionId: string, collection: string) => `${extensionId}\0${collection}`;

export const layer = Layer.effect(
  Store,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA synchronous = NORMAL`;
    yield* sql`PRAGMA temp_store = MEMORY`;
    yield* sql`PRAGMA cache_size = -16000`;
    yield* sql`CREATE TABLE IF NOT EXISTS store_documents (
      extension_id TEXT NOT NULL,
      collection TEXT NOT NULL,
      key TEXT NOT NULL,
      version INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (extension_id, collection, key)
    )`;
    yield* sql`CREATE TABLE IF NOT EXISTS store_collections (
      extension_id TEXT NOT NULL,
      collection TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (extension_id, collection)
    )`;
    yield* sql`CREATE TABLE IF NOT EXISTS store_values (
      extension_id TEXT NOT NULL,
      key TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (extension_id, key)
    )`;

    const changes = Feeds.make<DocumentChange>();
    const writes = yield* Semaphore.make(1);
    const watcherCounts = new Map<string, number>();
    const isWatched = (extensionId: string, collection: string) =>
      (watcherCounts.get(watchKey(extensionId, collection)) ?? 0) > 0;

    const readDocument = (extensionId: string, collection: string, key: string) =>
      Effect.map(
        sql<{ readonly data: string }>`SELECT data FROM store_documents
          WHERE extension_id = ${extensionId} AND collection = ${collection} AND key = ${key}`,
        (rows) => (rows[0] === undefined ? undefined : (JSON.parse(rows[0].data) as unknown)),
      );

    const bumpSequence = (extensionId: string, collection: string) =>
      Effect.map(
        sql<{
          readonly sequence: number;
        }>`INSERT INTO store_collections (extension_id, collection, sequence)
          VALUES (${extensionId}, ${collection}, 1)
          ON CONFLICT (extension_id, collection) DO UPDATE SET sequence = sequence + 1
          RETURNING sequence`,
        (rows) => rows[0]?.sequence ?? 0,
      );

    const currentSequence = (extensionId: string, collection: string) =>
      Effect.map(
        sql<{ readonly sequence: number }>`SELECT sequence FROM store_collections
          WHERE extension_id = ${extensionId} AND collection = ${collection}`,
        (rows) => rows[0]?.sequence ?? 0,
      );

    /** Field names are checked against FIELD, so they are safe inside the statement. */
    const select = (extensionId: string, collection: string, where: SdkStore.Where) => {
      const fields = Object.keys(where);
      const invalid = fields.find((field) => !FIELD.test(field));
      if (invalid !== undefined) return fail(`"${invalid}" is not a field a collection can index.`);
      const clauses = fields.map((field) => ` AND json_extract(data, '$.${field}') = ?`).join("");
      return Effect.map(
        sql.unsafe<{ readonly data: string }>(
          `SELECT data FROM store_documents WHERE extension_id = ? AND collection = ?${clauses} ORDER BY key`,
          [extensionId, collection, ...Object.values(where)],
        ),
        (rows) => rows.map((row) => JSON.parse(row.data) as unknown),
      );
    };

    /** Writes, then announces the change, as one step so sequences reach watchers in order. */
    const write = (
      extensionId: ExtensionId,
      collection: string,
      key: string,
      apply: Effect.Effect<unknown, unknown>,
      after: unknown,
    ) =>
      writes.withPermit(
        Effect.gen(function* () {
          const watched = isWatched(extensionId, collection);
          const change = yield* sql.withTransaction(
            Effect.gen(function* () {
              if (!watched && after !== undefined) {
                yield* apply;
                yield* bumpSequence(extensionId, collection);
                return undefined;
              }
              const before = yield* readDocument(extensionId, collection, key);
              if (before === undefined && after === undefined) return undefined;
              yield* apply;
              const sequence = yield* bumpSequence(extensionId, collection);
              return watched
                ? { extensionId, collection, key, sequence, before, after }
                : undefined;
            }),
          );
          if (change !== undefined) yield* changes.publish(change);
        }),
      );

    const forExtension = (extensionId: ExtensionId): Storage => ({
      declare: (collection, indexes) =>
        Effect.gen(function* () {
          yield* checkName(collection);
          for (const field of indexes) {
            if (!FIELD.test(field)) return yield* fail(`"${field}" cannot be an index.`);
            yield* sql.unsafe(
              `CREATE INDEX IF NOT EXISTS store_documents_by_${field}
                ON store_documents (extension_id, collection, json_extract(data, '$.${field}'))`,
            );
          }
        }).pipe(storeError),
      get: (collection, key) => readDocument(extensionId, collection, key).pipe(storeError),
      put: (collection, key, version, document) =>
        write(
          extensionId,
          collection,
          key,
          sql`INSERT INTO store_documents (extension_id, collection, key, version, data)
            VALUES (${extensionId}, ${collection}, ${key}, ${version}, ${JSON.stringify(document)})
            ON CONFLICT (extension_id, collection, key)
            DO UPDATE SET version = excluded.version, data = excluded.data`,
          document,
        ).pipe(storeError),
      delete: (collection, key) =>
        write(
          extensionId,
          collection,
          key,
          sql`DELETE FROM store_documents
            WHERE extension_id = ${extensionId} AND collection = ${collection} AND key = ${key}`,
          undefined,
        ).pipe(storeError),
      query: (collection, where) => select(extensionId, collection, where).pipe(storeError),
      watch: (collection, where, after, changesOnly) =>
        EffectStream.unwrap(
          Effect.gen(function* () {
            const watchedKey = watchKey(extensionId, collection);
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                watcherCounts.set(watchedKey, (watcherCounts.get(watchedKey) ?? 0) + 1);
              }),
              () =>
                Effect.sync(() => {
                  const next = (watcherCounts.get(watchedKey) ?? 1) - 1;
                  if (next <= 0) watcherCounts.delete(watchedKey);
                  else watcherCounts.set(watchedKey, next);
                }),
            );
            return changes.subscribe({
              snapshot: writes.withPermit(
                Effect.all({
                  documents: changesOnly
                    ? Effect.succeed([])
                    : select(extensionId, collection, where),
                  sequence: currentSequence(extensionId, collection),
                }),
              ),
              first: (snapshot) => (after === snapshot.sequence ? [] : [snapshotItem(snapshot)]),
              again: (snapshot) => [snapshotItem(snapshot)],
              each: (change, snapshot): ReadonlyArray<Item> => {
                if (
                  change.extensionId !== extensionId ||
                  change.collection !== collection ||
                  change.sequence <= snapshot.sequence
                ) {
                  return [];
                }
                const { sequence, key } = change;
                if (change.after !== undefined && matches(change.after, where)) {
                  return [{ sequence, item: { _tag: "Put", document: change.after } }];
                }
                if (change.before !== undefined && matches(change.before, where)) {
                  return [{ sequence, item: { _tag: "Deleted", key } }];
                }
                return [];
              },
            });
          }),
        ).pipe(EffectStream.mapError(toStoreError)),
      getValue: (key) =>
        Effect.map(
          sql<{ readonly data: string }>`SELECT data FROM store_values
            WHERE extension_id = ${extensionId} AND key = ${key}`,
          (rows) => (rows[0] === undefined ? undefined : (JSON.parse(rows[0].data) as unknown)),
        ).pipe(storeError),
      setValue: (key, value) =>
        sql`INSERT INTO store_values (extension_id, key, data)
          VALUES (${extensionId}, ${key}, ${JSON.stringify(value)})
          ON CONFLICT (extension_id, key) DO UPDATE SET data = excluded.data`.pipe(
          Effect.asVoid,
          storeError,
        ),
      deleteValue: (key) =>
        sql`DELETE FROM store_values WHERE extension_id = ${extensionId} AND key = ${key}`.pipe(
          Effect.asVoid,
          storeError,
        ),
    });

    return Store.of({ forExtension });
  }),
);
