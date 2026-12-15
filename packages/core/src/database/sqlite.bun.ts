import { Database, SQLiteError } from "bun:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  Layer.orDie(SqliteClient.layer(config))

// bun:sqlite throws SQLiteError, whose errno is SQLite's extended result code.
export const resultCode = (cause: unknown) => (cause instanceof SQLiteError ? cause.errno : undefined)

// Connections deliberately left open until the process exits; see retainWal.
const retained: Database[] = []

// When the last connection to a WAL database closes, SQLite checkpoints the WAL into the main file and deletes it.
// That needs an exclusive lock on the file, and in WAL mode every open connection holds a shared lock from its first
// read until it closes. After damage, one more connection that is never closed therefore makes the server's own close
// skip that checkpoint and leave the WAL beside the file for recovery, instead of folding a possibly poisoned WAL into
// it. bun:sqlite cannot set SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, which would do this directly.
export const retainWal = (filename: string) => {
  const db = new Database(filename, { readwrite: true, create: false })
  retained.push(db)
  db.query("PRAGMA schema_version").get()
}
