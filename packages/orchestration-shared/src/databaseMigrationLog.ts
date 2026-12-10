// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/databaseMigrationLog.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

// The server logs these around pending migrations; the desktop reads them from its output tail,
// which keeps only the last few thousand characters, so each progress line also marks a running upgrade.
import type { DatabaseMigrationProgress } from "@unblock/orchestration-contracts";

export const DATABASE_MIGRATIONS_STARTED_MESSAGE = "Running database migrations";
export const DATABASE_MIGRATION_PROGRESS_MESSAGE = "Upgrading database";
export const DATABASE_MIGRATIONS_FINISHED_MESSAGE = "Migrations ran successfully";

export function isRunningDatabaseMigrations(output: string): boolean {
  return (
    Math.max(
      output.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE),
      output.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE),
    ) > output.lastIndexOf(DATABASE_MIGRATIONS_FINISHED_MESSAGE)
  );
}

export function databaseMigrationProgress(
  output: string,
  previous: DatabaseMigrationProgress | null = null,
): DatabaseMigrationProgress | null {
  if (!isRunningDatabaseMigrations(output)) {
    return output.includes(DATABASE_MIGRATIONS_FINISHED_MESSAGE) ? null : previous;
  }
  const start = output.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const step = output.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE);
  if (step < start) return null;
  const end = output.indexOf("\n", step);
  const line = output.slice(step, end === -1 ? undefined : end);
  const match =
    /^Upgrading database \((\d+) of (\d+)\)/.exec(line) ??
    /(?:progress=|"progress"\s*:\s*)"(\d+) of (\d+)"/.exec(line);
  if (!match) return previous;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return Number.isSafeInteger(current) &&
    Number.isSafeInteger(total) &&
    current > 0 &&
    current <= total
    ? { current, total }
    : previous;
}
