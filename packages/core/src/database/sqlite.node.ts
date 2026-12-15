import { DatabaseSync } from "node:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer, Option, Schema } from "effect"
import type { SqlClient } from "effect/sql"

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  Layer.orDie(SqliteClient.layer(config))

// node:sqlite has no error class: SQLite failures are an Error marked ERR_SQLITE_ERROR that carries SQLite's extended
// result code in errcode.
const decodeDriverError = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.Literal("ERR_SQLITE_ERROR"), errcode: Schema.Number }),
)

export const resultCode = (cause: unknown) =>
  decodeDriverError(cause).pipe(
    Option.map((error) => error.errcode),
    Option.getOrUndefined,
  )

// Connections deliberately left open until the process exits. Mirrors retainWal in sqlite.bun.ts, which explains why;
// node:sqlite cannot set SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE either.
const retained: DatabaseSync[] = []
let exitHookRegistered = false

export const retainWal = (filename: string) => {
  const db = new DatabaseSync(filename)
  retained.push(db)
  db.prepare("PRAGMA schema_version").get()
  // On a natural Node exit (event loop drain), Node's BaseObject teardown calls sqlite3_close_v2 on the retained
  // DatabaseSync, which is now the last open connection and would checkpoint the WAL into the main file. Exiting via
  // process.exit in beforeExit skips BaseObject teardown so the WAL stays beside the main file for recovery.
  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.once("beforeExit", (code) => process.exit(process.exitCode ?? code))
  }
}
