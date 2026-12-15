import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

it.effect("migrates a fresh database through every upstream migration", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const recorded = yield* sql<{
      readonly migration_id: number;
      readonly name: string;
    }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
    assert.deepStrictEqual(
      recorded.map((row) => [row.migration_id, row.name]),
      migrationManifest.map(([id, name]) => [id, name]),
    );
    const [foreignKeys] = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
    assert.strictEqual(foreignKeys?.foreign_keys, 1);
    assert.strictEqual(
      SqlitePersistence.CURRENT_MIGRATIONS_FINGERPRINT,
      SqlitePersistence.migrationFingerprint(migrationManifest),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
