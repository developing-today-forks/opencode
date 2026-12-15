import { Database as SQLite } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { open, readFile, stat } from "node:fs/promises"
import path from "path"
import { sql } from "drizzle-orm"
import { Cause, Effect, Exit, Layer } from "effect"
import { Database } from "@opencode/core/database/database"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabasePreflight } from "@opencode/core/database/preflight"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { sqliteLayer } from "#sqlite"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"

// Guards runtime corruption handling and schema-bootstrap refusal:
// - `requireSchema` refuses to bootstrap a fresh schema over a SQLite file that once held a schema
//   (schema_version > 0 or page_count > 1) and now has no user tables;
// - `DatabaseDamage.guard` fail-stops after the first SQLITE_IOERR / SQLITE_CORRUPT / SQLITE_NOTADB
//   error so later statements and transactions are rejected before reaching SQLite;
// - `retainWal` holds an extra shared-lock connection after damage so closing the database does not
//   checkpoint a potentially poisoned WAL into the main file.
// Pre-open header, orphan-group, provenance, and owner-protocol checks live in `database.ts` /
// `owner.ts` and are covered by `database-no-clobber.test.ts` and `database-owner.test.ts`.
// Each test's oracle is the bytes on disk and WAL size after close.

// Fixtures written with bun:sqlite, SQLite result codes and WAL retention are stock-engine behavior; TursoDB refuses
// those fixtures at open with its own error instead (#2492).
const TURSO = process.env.OPENCODE_DB_ENGINE === "turso"

const withDatabase = <A, E>(
  filename: string,
  body: Effect.Effect<A, E, Database.Service>,
  runtime?: { readonly token: string; readonly url?: () => string | undefined },
) =>
  Effect.runPromiseExit(
    body.pipe(
      Effect.provide(Database.layer({ path: filename }, runtime)),
      Effect.scoped,
      Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
    ),
  )

// The defect message a layer that refused to open died with.
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "opened"

const walSize = (filename: string) =>
  stat(`${filename}-wal`).then(
    (info) => info.size,
    () => 0,
  )

describe("Database requireSchema guard", () => {
  test.skipIf(TURSO)(
    "refuses to bootstrap a fresh schema over a file that lost its tables (via layerFromClient and Database.layer)",
    async () => {
      await using tmp = await tmpdir()
      const filename = path.join(tmp.path, "opencode.db")
      // Already in WAL mode so opening it does not rewrite page 1 to switch journal modes.
      const raw = new SQLite(filename)
      raw.run("PRAGMA journal_mode = WAL")
      raw.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, data TEXT)")
      const insert = raw.prepare("INSERT INTO session_v2 VALUES (?, ?)")
      for (const id of Array.from({ length: 200 }, (_, index) => index)) insert.run(String(id), "x".repeat(500))
      raw.run("DROP TABLE session_v2")
      raw.close()
      const before = await readFile(filename)

      // 1. Direct layerFromClient path exercises DatabasePreflight.requireSchema directly.
      const clientExit = await Effect.runPromiseExit(
        Effect.void.pipe(
          Effect.provide(Database.layerFromClient.pipe(Layer.provide(sqliteLayer({ filename })))),
          Effect.scoped,
          Effect.provideService(Global.Service, Global.make({ data: tmp.path })),
        ),
      )
      expect(refusal(clientExit)).toContain("refusing to create a fresh schema")
      expect(await readFile(filename)).toEqual(before)

      // 2. Database.layer refuses the same file read-only before opening RW and leaves it untouched.
      const layerExit = await withDatabase(filename, Effect.void)
      expect(Exit.isFailure(layerExit)).toBe(true)
      expect(await readFile(filename)).toEqual(before)

      const after = new SQLite(filename, { readonly: true })
      expect(after.query("SELECT count(*) AS count FROM sqlite_master").get()).toEqual({ count: 0 })
      after.close()
    },
  )

  test.skipIf(TURSO)("allows bootstrapping a brand-new file and a 1-page WAL-switched empty database", async () => {
    await using tmp = await tmpdir()
    const fresh = path.join(tmp.path, "fresh.db")
    const switched = path.join(tmp.path, "switched.db")
    const raw = new SQLite(switched)
    raw.run("PRAGMA journal_mode = WAL")
    raw.close()

    // requireSchema allows a 1-page schema_version=0 WAL-switched database.
    const checkSwitched = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* DatabasePreflight.requireSchema(db, switched)
      }).pipe(Effect.provide(sqliteLayer({ filename: switched })), Effect.scoped),
    )
    expect(refusal(checkSwitched)).toBe("opened")

    // Database.layer bootstraps a brand-new file cleanly with runtime ownership enabled.
    const tables = Effect.gen(function* () {
      const { db } = yield* Database.Service
      return yield* db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name = 'migration'`)
    })
    const exit = await withDatabase(fresh, tables, { token: "tok-fresh" })
    expect(refusal(exit)).toBe("opened")
    expect(Exit.isSuccess(exit) && exit.value).toEqual([{ name: "migration" }])
  })
})

describe.skipIf(TURSO)("Database fail-stop on damage", () => {
  test("rejects all work after the first corruption error and keeps the WAL out of the main file", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    const setup = await withDatabase(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`CREATE TABLE _probe (value TEXT)`)
        yield* db.run(sql`INSERT INTO _probe VALUES ('intact')`)
      }),
      { token: "tok-setup" },
    )
    expect(refusal(setup)).toBe("opened")
    // Control for the oracle below: a healthy close checkpoints, leaving no WAL frames behind.
    expect(await walSize(filename)).toBe(0)

    // Corrupt the probe table's root page on disk while leaving page 1 and OpenCode's schema intact.
    const raw = new SQLite(filename, { readonly: true })
    const root = raw.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = '_probe'").get()
    const size = raw.query<{ page_size: number }, []>("PRAGMA page_size").get()
    raw.close()
    const file = await open(filename, "r+")
    await file.write(Buffer.alloc(size!.page_size, 0xff), 0, size!.page_size, (root!.rootpage - 1) * size!.page_size)
    await file.close()

    const outcome = await withDatabase(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        // Uncheckpointed frames that a close-time checkpoint would fold into the damaged file.
        yield* db.run(sql`CREATE TABLE _after (value TEXT)`)
        const corrupt = yield* db.all(sql`SELECT * FROM _probe`).pipe(Effect.flip)
        // A statement that is fine on its own is now rejected before it reaches SQLite, and so is a transaction.
        const after = yield* db.get(sql`SELECT 1`).pipe(Effect.flip)
        const transaction = yield* db
          .transaction((tx) => tx.run(sql`INSERT INTO _after VALUES ('x')`))
          .pipe(Effect.flip)
        return {
          corrupt: StorageFailure.message(Cause.die(corrupt)),
          after: StorageFailure.message(Cause.die(after)),
          transaction: StorageFailure.message(Cause.die(transaction)),
        }
      }),
      { token: "tok-damage" },
    )

    expect(Exit.isSuccess(outcome) && outcome.value).toEqual({
      corrupt: "Storage is damaged",
      after: "Storage is damaged; this server stopped using it and must be restarted after it is repaired",
      transaction: "Storage is damaged; this server stopped using it and must be restarted after it is repaired",
    })
    // The layer closed its connection, but the WAL holding _after was not checkpointed into the main file.
    expect(await walSize(filename)).toBeGreaterThan(0)
  })
})
