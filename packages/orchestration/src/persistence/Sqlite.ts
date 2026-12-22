// Stand-in for T3 Code's apps/server/src/persistence/Sqlite.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Opens the SQLite client with upstream's pragmas and migrations, without server ownership or the V1 import.

import * as NodeCrypto from "node:crypto";

import * as NodeSqliteClient from "@unblock/orchestration-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { ensureThreadListIndex } from "../host/thread-list-index.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export const migrationFingerprint = (rows: ReadonlyArray<readonly [id: number, name: string]>) =>
  NodeCrypto.createHash("sha256")
    .update(rows.map(([id, name]) => `${id}:${name}`).join("\n"))
    .digest("hex");

// Checked against Migrations.migrationManifest in Sqlite.test.ts so warm boots skip importing every migration file.
export const CURRENT_MIGRATIONS_FINGERPRINT =
  "ac140fdb08d8ce63e957446495b6b395b3dfdbc180a0fac3f7619f19290919a4";

const isSchemaCurrent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return false;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
  return (
    migrationFingerprint(recorded.map((row) => [row.migration_id, row.name])) ===
    CURRENT_MIGRATIONS_FINGERPRINT
  );
});

const layerSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    const tables = yield* sql<{
      readonly count: number;
    }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
    if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
    if (yield* isSchemaCurrent) {
      yield* Effect.logDebug("Database schema is current");
    } else {
      const { runMigrations } = yield* Effect.promise(() => import("./Migrations.ts"));
      // Index builds sort the whole history, which can spill to disk instead of filling memory.
      yield* sql`PRAGMA temp_store = FILE;`;
      yield* runMigrations();
    }
    yield* sql`PRAGMA temp_store = MEMORY;`;
    yield* ensureThreadListIndex;
    const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
    if (statTables.length > 0) {
      yield* sql`DELETE FROM sqlite_stat1;`;
      yield* sql`ANALYZE sqlite_schema;`;
    }
  }).pipe(Effect.withSpan("Sqlite.setup")),
);

export const layerFromPath = Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
  return Layer.provideMerge(
    layerSetup,
    NodeSqliteClient.layer({
      filename: dbPath,
      readerWorker: true,
      writerWorker: true,
      spanAttributes: { "db.name": path.basename(dbPath) },
    }),
  );
}, Layer.unwrap);

export const layerMemory = Layer.provideMerge(
  layerSetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);
