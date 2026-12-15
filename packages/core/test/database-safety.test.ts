import { Database as SQLite } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { open, readFile, stat, writeFile } from "node:fs/promises"
import path from "path"
import { sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import fc from "fast-check"
import { Database } from "@opencode/core/database/database"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"

// Guards against the 2026-12-14 incident: a second process wrote the live database while the server ran, the server
// kept serving for two hours on "database disk image is malformed", and after its shutdown checkpoint the next start
// found a blank file and bootstrapped a fresh schema over it. Each test's oracle is the file on disk: refusals must
// leave it byte-identical, and a damaged database must keep its uncheckpointed WAL.

// Fixtures written with bun:sqlite, SQLite result codes and WAL retention are stock-engine behavior; TursoDB refuses
// those fixtures at open with its own error instead (#2492).
const TURSO = process.env.OPENCODE_DB_ENGINE === "turso"

const withDatabase = <A, E>(filename: string, body: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromiseExit(
    body.pipe(
      Effect.provide(Database.layer({ path: filename })),
      Effect.scoped,
      Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
    ),
  )

const opened = Effect.void

// The defect message a layer that refused to open died with.
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "opened"

const snapshot = (filename: string) =>
  Promise.all(["", "-wal", "-shm"].map((suffix) => readFile(filename + suffix).catch(() => null)))

const walSize = (filename: string) =>
  stat(`${filename}-wal`).then(
    (info) => info.size,
    () => 0,
  )

describe("Database startup refusal", () => {
  test("refuses any non-empty file without a SQLite header and leaves it untouched", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    const magic = Buffer.from("SQLite format 3\u0000", "latin1")
    await fc.assert(
      fc.asyncProperty(
        fc
          .uint8Array({ minLength: 1, maxLength: 4096 })
          .filter((bytes) => !Buffer.from(bytes).subarray(0, 16).equals(magic)),
        async (bytes) => {
          await writeFile(filename, bytes)
          expect(refusal(await withDatabase(filename, opened))).toContain("does not start with a SQLite header")
          expect(new Uint8Array(await readFile(filename))).toEqual(bytes)
        },
      ),
      { numRuns: 50 },
    )
  })

  test("refuses an empty file whose WAL still holds data", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    await writeFile(filename, "")
    await writeFile(`${filename}-wal`, "frames that only exist here")
    const before = await snapshot(filename)

    expect(refusal(await withDatabase(filename, opened))).toContain("its write-ahead log")
    expect(await snapshot(filename)).toEqual(before)
  })

  test.skipIf(TURSO)("refuses to bootstrap a fresh schema over a file that lost its tables", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    // Already in WAL mode, like a live database, so opening it doesn't rewrite the header to switch modes.
    const raw = new SQLite(filename)
    raw.run("PRAGMA journal_mode = WAL")
    raw.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, data TEXT)")
    const insert = raw.prepare("INSERT INTO session_v2 VALUES (?, ?)")
    for (const id of Array.from({ length: 200 }, (_, index) => index)) insert.run(String(id), "x".repeat(500))
    raw.run("DROP TABLE session_v2")
    raw.close()
    const before = await readFile(filename)

    expect(refusal(await withDatabase(filename, opened))).toContain("refusing to create a fresh schema")
    // The connection only read the file: no schema was bootstrapped into it.
    expect(await readFile(filename)).toEqual(before)
    const after = new SQLite(filename, { readonly: true })
    expect(after.query("SELECT count(*) AS count FROM sqlite_master").get()).toEqual({ count: 0 })
    after.close()
  })

  test("still bootstraps a new file and one a previous start only switched to WAL", async () => {
    await using tmp = await tmpdir()
    const fresh = path.join(tmp.path, "fresh.db")
    const switched = path.join(tmp.path, "switched.db")
    const raw = new SQLite(switched)
    raw.run("PRAGMA journal_mode = WAL")
    raw.close()

    const tables = Effect.gen(function* () {
      const { db } = yield* Database.Service
      return yield* db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name = 'migration'`)
    })
    for (const filename of [fresh, switched]) {
      const exit = await withDatabase(filename, tables)
      expect(refusal(exit)).toBe("opened")
      expect(Exit.isSuccess(exit) && exit.value).toEqual([{ name: "migration" }])
    }
  })
})

describe("Database ownership fence", () => {
  const ownedBy = async (filename: string, owner: string) => {
    await writeFile(`${filename}.owner.json`, owner)
    return refusal(await withDatabase(filename, opened))
  }

  test("refuses while a token-less owner file from an older build names a live process", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    // The exact shape found beside the incident database; the test runner's parent is a live process that isn't us.
    const owner = JSON.stringify({ pid: process.ppid, url: "http://127.0.0.1:58805", continuity: "core" })

    expect(await ownedBy(filename, owner)).toContain(`is owned by running PID ${process.ppid}`)
    // Refused before SQLite created anything.
    expect(await snapshot(filename)).toEqual([null, null, null])
  })

  test("refuses an owner on another host and an unreadable owner file", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")

    expect(await ownedBy(filename, JSON.stringify({ pid: 1, host: "elsewhere.invalid" }))).toContain("on another host")
    expect(await ownedBy(filename, "{")).toContain("unreadable owner file")
  })

  test("opens when the owner is this process or has exited", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    const exited = Bun.spawn([process.execPath, "-e", ""])
    await exited.exited

    expect(await ownedBy(filename, JSON.stringify({ pid: process.pid }))).toBe("opened")
    expect(await ownedBy(filename, JSON.stringify({ pid: exited.pid }))).toBe("opened")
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
    )
    expect(refusal(setup)).toBe("opened")
    // Control for the oracle below: a healthy close checkpoints, leaving no WAL frames behind.
    expect(await walSize(filename)).toBe(0)

    // Overwrite the probe table's page, the way a stray writer would, leaving the schema on page 1 readable.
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
