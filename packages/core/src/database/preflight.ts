export * as DatabasePreflight from "./preflight.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { EffectDrizzleSqlite } from "./drizzle.js"

/**
 * Refuses to bootstrap a fresh schema over a SQLite file that once held one. Call after the
 * connection opens and before owner-table DDL or migrations.
 *
 * Migrations bootstrap whenever they find no user tables. A brand-new file never had a schema
 * (`schema_version === 0`) and is at most one page (written when switched to WAL). A file with
 * no tables that is larger or whose schema changed previously lost its schema; bootstrapping
 * over it would turn a recoverable file into a valid, empty database.
 */
export const requireSchema = Effect.fnUntraced(function* (
  db: EffectDrizzleSqlite.EffectSQLiteDatabase,
  filename: string,
) {
  // Reading the schema cookie and page count is cheap on any file size, and fails immediately
  // if page 1 is unreadable rather than scanning the entire database with integrity_check.
  const version = yield* db.get<{ schema_version: number }>(sql`PRAGMA schema_version`)
  const pages = yield* db.get<{ page_count: number }>(sql`PRAGMA page_count`)
  const tables = yield* db.get<{ count: number }>(
    sql`SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  )
  if (tables?.count !== 0) return
  if (version?.schema_version === 0 && (pages?.page_count ?? 0) <= 1) return
  return yield* Effect.die(
    new Error(
      `Database ${filename} has no tables but is not a new file (schema_version ${version?.schema_version}, ` +
        `${pages?.page_count} pages); refusing to create a fresh schema over it. Keep the file and its -wal/-shm ` +
        "files together and restore or repair them; move them aside only to deliberately start empty.",
    ),
  )
})
