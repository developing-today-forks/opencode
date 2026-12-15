import { Database as SQLite } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { open, readFile, stat } from "node:fs/promises"
import path from "path"
import { sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Database } from "@opencode/core/database/database"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabasePreflight } from "@opencode/core/database/preflight"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { resultCode, sqliteLayer } from "#sqlite"
import { isSqlError } from "effect/sql/SqlError"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"

// Guards runtime corruption handling and schema-bootstrap refusal:
// - `requireSchema` refuses to bootstrap a fresh schema over a SQLite file that once held a schema
//   (schema_version > 0 or page_count > 1) and now has no user tables, before any header write;
// - `DatabaseDamage.guard` fail-stops after the first SQLITE_IOERR / SQLITE_CORRUPT / SQLITE_NOTADB
//   error so later statements and transactions (including ones already queued for the connection) are
//   rejected before reaching SQLite, while SQLITE_CORRUPT_VTAB from a drifted FTS5 index stays per-query;
// - `retainWal` holds an extra shared-lock connection after damage so closing the database does not
//   checkpoint a potentially poisoned WAL into the main file, including at a normal Node process exit.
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
      insert.finalize()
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

  // Oracle: the file's bytes. A rollback-journal-mode file would have page 1 rewritten by PRAGMA journal_mode = WAL
  // (file-format versions, change counter), so requireSchema has to refuse before that switch.
  test.skipIf(TURSO)("refuses a schema-less rollback-journal file before switching it to WAL", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    const raw = new SQLite(filename)
    raw.run("PRAGMA journal_mode = DELETE")
    raw.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, data TEXT)")
    const insert = raw.prepare("INSERT INTO session_v2 VALUES (?, ?)")
    for (const id of Array.from({ length: 50 }, (_, index) => index)) insert.run(String(id), "x".repeat(500))
    insert.finalize()
    raw.run("DROP TABLE session_v2")
    raw.close()
    const before = await readFile(filename)

    const exit = await Effect.runPromiseExit(
      Effect.void.pipe(
        // disableWAL: the driver would otherwise switch journal modes on open, before Database code runs.
        Effect.provide(Database.layerFromClient.pipe(Layer.provide(sqliteLayer({ filename, disableWAL: true })))),
        Effect.scoped,
        Effect.provideService(Global.Service, Global.make({ data: tmp.path })),
      ),
    )
    expect(refusal(exit)).toContain("refusing to create a fresh schema")
    expect(await readFile(filename)).toEqual(before)
  })
})

// A valid OpenCode database whose `_probe` table root page is overwritten on disk, with page 1 and OpenCode's schema
// intact, and a healthy close so no WAL frames are left behind.
const corruptedDatabase = async (dir: string) => {
  const filename = path.join(dir, "opencode.db")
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
  // Control for the WAL oracles: a healthy close checkpoints, leaving no WAL frames behind.
  expect(await walSize(filename)).toBe(0)

  const raw = new SQLite(filename, { readonly: true })
  const root = raw.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = '_probe'").get()
  const size = raw.query<{ page_size: number }, []>("PRAGMA page_size").get()
  raw.close()
  const file = await open(filename, "r+")
  await file.write(Buffer.alloc(size!.page_size, 0xff), 0, size!.page_size, (root!.rootpage - 1) * size!.page_size)
  await file.close()
  return filename
}

const DAMAGED = "Storage is damaged; this server stopped using it and must be restarted after it is repaired"

describe.skipIf(TURSO)("Database fail-stop on damage", () => {
  test("rejects all work after the first corruption error and keeps the WAL out of the main file", async () => {
    await using tmp = await tmpdir()
    const filename = await corruptedDatabase(tmp.path)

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
      after: DAMAGED,
      transaction: DAMAGED,
    })
    // The layer closed its connection, but the WAL holding _after was not checkpointed into the main file.
    expect(await walSize(filename)).toBeGreaterThan(0)
  })

  // Oracle: a separate read-only connection counts the queued rows after the layer closed. Without the guard
  // re-checking after its turn on the connection, the inserts that were already waiting behind the transaction would
  // run once it rolled back and land in the WAL.
  test("rejects statements that were already waiting for the connection when damage was detected", async () => {
    await using tmp = await tmpdir()
    const filename = await corruptedDatabase(tmp.path)

    const outcome = await withDatabase(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`CREATE TABLE _queued (value INTEGER)`)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return yield* tx.all(sql`SELECT * FROM _probe`)
            }),
          )
          .pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(entered)
        const queued = yield* Effect.forEach(Array.from({ length: 5 }, (_, index) => index), (index) =>
          db.run(sql`INSERT INTO _queued VALUES (${index})`).pipe(Effect.flip, Effect.forkChild),
        )
        // Let every queued insert start and park behind the transaction before it hits the corrupted page.
        for (const _ of Array.from({ length: 20 })) yield* Effect.yieldNow
        yield* Deferred.succeed(release, undefined)
        const failed = yield* Fiber.join(holder)
        const rejected = yield* Effect.forEach(queued, (fiber) => Fiber.join(fiber))
        return {
          transaction: StorageFailure.message(Cause.die(failed)),
          queued: rejected.map((error) => StorageFailure.message(Cause.die(error))),
        }
      }),
      { token: "tok-queued" },
    )

    expect(Exit.isSuccess(outcome) && outcome.value).toEqual({
      transaction: "Storage is damaged",
      queued: Array.from({ length: 5 }, () => DAMAGED),
    })
    const raw = new SQLite(filename, { readonly: true })
    expect(raw.query("SELECT count(*) AS count FROM _queued").get()).toEqual({ count: 0 })
    raw.close()
  })

  // Oracle: whether a later healthy statement on the same service still succeeds. An external-content FTS5 index that
  // drifted from its content table reports SQLITE_CORRUPT_VTAB (267) while every database page is intact.
  test("does not fail-stop a healthy database on SQLITE_CORRUPT_VTAB from a drifted FTS5 index", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    const outcome = await withDatabase(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`CREATE TABLE doc (id INTEGER PRIMARY KEY, body TEXT)`)
        yield* db.run(sql`CREATE VIRTUAL TABLE doc_fts USING fts5(body, content='doc', content_rowid='id')`)
        yield* db.run(sql`INSERT INTO doc VALUES (1, 'alpha beta')`)
        yield* db.run(sql`INSERT INTO doc_fts(rowid, body) VALUES (1, 'alpha beta')`)
        // Removing the content row without the matching FTS5 'delete' leaves the index pointing at a missing row.
        yield* db.run(sql`DELETE FROM doc WHERE id = 1`)
        const drifted = yield* db.all(sql`SELECT rowid, body FROM doc_fts WHERE doc_fts MATCH 'alpha'`).pipe(Effect.flip)
        const healthy = yield* db.get<{ one: number }>(sql`SELECT 1 AS one`)
        yield* db.run(sql`INSERT INTO doc VALUES (2, 'still writable')`)
        const rows = yield* db.all<{ id: number }>(sql`SELECT id FROM doc`)
        const failure = Cause.isCause(drifted.cause) ? Cause.squash(drifted.cause) : drifted
        return { code: isSqlError(failure) ? resultCode(failure.reason.cause) : undefined, healthy, rows }
      }),
      { token: "tok-fts" },
    )

    expect(Exit.isSuccess(outcome) && outcome.value).toEqual({ code: 267, healthy: { one: 1 }, rows: [{ id: 2 }] })
  })

  // Oracle: the main file's bytes and the WAL after a real Node process that tripped the guard exits on its own.
  // Node's normal-exit teardown closes the retained connection last, which would checkpoint the WAL into the main
  // file and delete it.
  test.skipIf(process.platform === "win32" || !Bun.which("node"))(
    "keeps the WAL out of the main file when a Node process that tripped the guard exits on its own",
    async () => {
      await using tmp = await tmpdir()
      const filename = await corruptedDatabase(tmp.path)
      const before = await readFile(filename)

      const built = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "fixture", "database-damage-node-child.ts")],
        outdir: path.join(tmp.path, "node-bundle"),
        target: "node",
        conditions: ["node"],
        format: "esm",
      })
      expect(built.logs).toEqual([])
      expect(built.success).toBe(true)

      const child = Bun.spawn([Bun.which("node")!, built.outputs[0]!.path, filename], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, OPENCODE_DB: undefined, OPENCODE_DATA_DIR: undefined },
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ runtime: "node", outcome: "Storage is damaged" })
      expect(await walSize(filename)).toBeGreaterThan(0)
      expect(await readFile(filename)).toEqual(before)
    },
    60_000,
  )
})
