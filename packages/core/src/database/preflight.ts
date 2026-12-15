export * as DatabasePreflight from "./preflight.js"

import os from "node:os"
import { open, readFile, stat } from "node:fs/promises"
import { sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { EffectDrizzleSqlite } from "./drizzle.js"

// The 16-byte magic string every SQLite database file starts with (https://sqlite.org/fileformat.html#magic_header_string).
const MAGIC = "SQLite format 3\u0000"

/**
 * Checks a database file before any SQLite connection opens it.
 *
 * Runs before the file is created or chmod-ed, so a refusal leaves the file and its sidecars exactly as found.
 */
export async function check(filename: string) {
  await requireNoLiveOwner(filename)
  const main = await size(filename)
  const wal = await size(`${filename}-wal`)
  // A WAL without its main file means the main file was deleted or truncated; opening would start a new database and
  // SQLite would then discard the WAL, which may be the only remaining copy of recent writes.
  if (main === 0 && wal > 0)
    throw new Error(
      `Database ${filename} is empty but its write-ahead log ${filename}-wal is not; refusing to create a new database ` +
        "over it. Restore the database file, or move both files aside to start empty.",
    )
  if (main > 0) await requireHeader(filename)
}

/**
 * Refuses to bootstrap a fresh schema over a file that once held one. Call after the connection opens and before
 * migrations.
 *
 * Migrations bootstrap whenever they find no tables. A healthy new file never had a schema (schema_version 0) and is
 * at most one page, written when the connection switched it to WAL. A file with no tables that is larger or whose
 * schema changed before is one that lost its schema, for example to a damaged WAL folded in by a checkpoint, and
 * bootstrapping over it would turn a recoverable file into a valid, empty database.
 */
export const requireSchema = Effect.fnUntraced(function* (
  db: EffectDrizzleSqlite.EffectSQLiteDatabase,
  filename: string,
) {
  // Reading the schema cookie is cheap on any size of file, and fails on a header or first page SQLite can't read,
  // which a full integrity_check would only find after reading every page.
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

// Written by servers that own the file (#3197). Older builds wrote only pid, url and continuity, with no token, host
// or process identity; every field but pid is optional here so those files are still honored.
const decodeOwner = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, host: Schema.optional(Schema.String) })),
)

// Two processes writing one database is how the file this guards against got damaged, so any doubt refuses. The pid
// is not checked against a recorded process identity, so a stale file whose pid was reused also refuses until removed;
// a server that exits normally removes its own file.
async function requireNoLiveOwner(filename: string) {
  const ownerFile = `${filename}.owner.json`
  const text = await readFile(ownerFile, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (text === undefined) return
  const owner = decodeOwner(text)
  const refuse = (reason: string) =>
    new Error(
      `Database ${filename} ${reason}; refusing to open it from a second process. Attach to the running server ` +
        `instead. If no server uses this file any more, stop every process using it and remove ${ownerFile}.`,
    )
  if (Option.isNone(owner)) throw refuse(`has an unreadable owner file ${ownerFile}`)
  if (owner.value.pid === process.pid) return
  if (owner.value.host !== undefined && owner.value.host !== os.hostname())
    throw refuse(`is owned by PID ${owner.value.pid} on another host, ${owner.value.host}`)
  if (alive(owner.value.pid)) throw refuse(`is owned by running PID ${owner.value.pid}`)
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function size(filename: string) {
  return stat(filename).then(
    (info) => info.size,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return 0
      throw error
    },
  )
}

async function requireHeader(filename: string) {
  const file = await open(filename, "r")
  const header = await file.read(Buffer.alloc(100), 0, 100, 0).finally(() => file.close())
  if (header.bytesRead === 100 && header.buffer.toString("latin1", 0, MAGIC.length) === MAGIC) return
  throw new Error(
    `Database ${filename} is not empty but does not start with a SQLite header; refusing to open it, which could ` +
      "overwrite it with a new database. Restore the file from a backup or move it aside to start empty.",
  )
}
