import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import fs from "node:fs/promises"
import { statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Exit, Layer, Scope } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { KVTable } from "@opencode/core/kv/sql"
import { Global } from "@opencode/util/global"

const makeArtifactDir = async (prefix: string) => {
  const base = process.env.DB_PREVENTION_EVIDENCE_ROOT || os.tmpdir()
  return fs.realpath(await fs.mkdtemp(path.join(base, prefix)))
}

const openDatabase = (
  filename: string,
  dataDir: string,
  runtime?: { readonly token: string; readonly url?: () => string | undefined },
) =>
  Effect.runPromise(
    Layer.build(Database.layer({ path: filename }, runtime)).pipe(
      Effect.scoped,
      Effect.provideService(Global.Service, Global.make({ data: dataDir })),
      Effect.exit,
    ),
  )

// Independent oracle: for every refused open, pre-existing sentinel bytes and inode
// must be identical after the call, with zero WAL/SHM/owner sidecars or schema mutations.
describe("Database no-clobber & provenance refusal", () => {
  test("refuses a non-SQLite sentinel file without modifying bytes, inode, mode, or sidecars", async () => {
    const dir = await makeArtifactDir("db-guard-nonsqlite-")
    const file = path.join(dir, "opencode.db")
    const sentinel = "NON-SQLITE-SENTINEL-DO-NOT-CLOBBER\n"
    await fs.writeFile(file, sentinel, { mode: 0o644 })
    const before = statSync(file)

    const exit = await openDatabase(file, dir, { token: "tok-nonsqlite" })

    expect(Exit.isFailure(exit)).toBe(true)
    const after = statSync(file)
    expect(after.ino).toBe(before.ino)
    expect(after.size).toBe(before.size)
    if (process.platform !== "win32") expect(after.mode & 0o777).toBe(before.mode & 0o777)
    expect(await fs.readFile(file, "utf8")).toBe(sentinel)
    expect(await fs.exists(file + "-wal")).toBe(false)
    expect(await fs.exists(file + "-shm")).toBe(false)
    expect(await fs.exists(file + ".owner.json")).toBe(false)
  })

  test("refuses a pre-existing 0-byte file instead of bootstrapping over a truncated database", async () => {
    const dir = await makeArtifactDir("db-guard-empty-")
    const file = path.join(dir, "opencode.db")
    await fs.writeFile(file, "")
    const before = statSync(file)

    const exit = await openDatabase(file, dir, { token: "tok-empty" })

    expect(Exit.isFailure(exit)).toBe(true)
    const after = statSync(file)
    expect(after.ino).toBe(before.ino)
    expect(after.size).toBe(0)
    expect(await fs.exists(file + "-wal")).toBe(false)
    expect(await fs.exists(file + ".owner.json")).toBe(false)
  })

  test("refuses a pre-existing blank nonempty SQLite database before WAL, owner DDL, or migrations", async () => {
    const dir = await makeArtifactDir("db-guard-blank-sqlite-")
    const file = path.join(dir, "opencode.db")
    const setup = new Sqlite(file)
    setup.run("VACUUM")
    setup.close()
    const beforeBytes = await fs.readFile(file)
    const before = statSync(file)

    const exit = await openDatabase(file, dir, { token: "tok-blank" })

    expect(Exit.isFailure(exit)).toBe(true)
    const after = statSync(file)
    expect(after.ino).toBe(before.ino)
    expect(Buffer.compare(await fs.readFile(file), beforeBytes)).toBe(0)
    expect(await fs.exists(file + "-wal")).toBe(false)
    expect(await fs.exists(file + ".owner.json")).toBe(false)
  })

  test("refuses a foreign SQLite database with a generic session table before WAL, owner DDL, or migrations", async () => {
    const dir = await makeArtifactDir("db-guard-generic-session-")
    const file = path.join(dir, "opencode.db")
    const foreign = new Sqlite(file)
    foreign.run("CREATE TABLE session (id TEXT PRIMARY KEY, token TEXT NOT NULL)")
    foreign.run("INSERT INTO session (id, token) VALUES ('foreign-1', 'keep-me')")
    foreign.close()
    const beforeBytes = await fs.readFile(file)
    const before = statSync(file)

    const exit = await openDatabase(file, dir, { token: "tok-foreign-session" })

    expect(Exit.isFailure(exit)).toBe(true)
    const after = statSync(file)
    expect(after.ino).toBe(before.ino)
    expect(Buffer.compare(await fs.readFile(file), beforeBytes)).toBe(0)
    expect(await fs.exists(file + "-wal")).toBe(false)
    expect(await fs.exists(file + ".owner.json")).toBe(false)
    const inspect = new Sqlite(file, { readonly: true })
    const tables = inspect
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name)
    const rows = inspect.query<{ id: string; token: string }, []>("SELECT id, token FROM session").all()
    inspect.close()
    expect(tables).toEqual(["session"])
    expect(rows).toEqual([{ id: "foreign-1", token: "keep-me" }])
  })

  test("refuses a foreign SQLite database carrying a non-zero application_id", async () => {
    const dir = await makeArtifactDir("db-guard-appid-")
    const file = path.join(dir, "opencode.db")
    const foreign = new Sqlite(file)
    foreign.run("PRAGMA application_id = 1329812051")
    foreign.run("CREATE TABLE root (id INTEGER PRIMARY KEY)")
    foreign.close()
    const beforeBytes = await fs.readFile(file)
    const before = statSync(file)

    const exit = await openDatabase(file, dir, { token: "tok-appid" })

    expect(Exit.isFailure(exit)).toBe(true)
    expect(statSync(file).ino).toBe(before.ino)
    expect(Buffer.compare(await fs.readFile(file), beforeBytes)).toBe(0)
    expect(await fs.exists(file + ".owner.json")).toBe(false)
  })

  test.skipIf(process.platform === "win32")(
    "refuses a pre-existing multiply-linked (hardlinked) database file before use",
    async () => {
      const dir = await makeArtifactDir("db-guard-hardlink-")
      const file = path.join(dir, "opencode.db")
      const alias = path.join(dir, "hardlink-alias.db")
      // First create a legitimate OpenCode DB, then hardlink it before reopening.
      const created = await openDatabase(file, dir, { token: "tok-init" })
      expect(Exit.isSuccess(created)).toBe(true)
      await fs.link(file, alias)
      expect(statSync(file).nlink).toBe(2)

      const exit = await openDatabase(file, dir, { token: "tok-reopen-hardlinked" })

      expect(Exit.isFailure(exit)).toBe(true)
      expect(await fs.exists(file + ".owner.json")).toBe(false)
    },
  )

  test.skipIf(process.platform === "win32")("refuses a symlink database path before use", async () => {
    const dir = await makeArtifactDir("db-guard-symlink-")
    const target = path.join(dir, "real.db")
    const link = path.join(dir, "alias.db")
    const created = await openDatabase(target, dir, { token: "tok-init" })
    expect(Exit.isSuccess(created)).toBe(true)
    await fs.symlink(target, link)

    const exit = await openDatabase(link, dir, { token: "tok-symlink" })

    expect(Exit.isFailure(exit)).toBe(true)
    expect(await fs.exists(target + ".owner.json")).toBe(false)
  })

  test("owner finalizer does not remove a successor's .owner.json sidecar", async () => {
    const dir = await makeArtifactDir("db-guard-owner-finalizer-")
    const file = path.join(dir, "opencode.db")
    const ownerFile = file + ".owner.json"
    const successor = JSON.stringify({
      token: "successor-token",
      host: os.hostname(),
      pid: process.pid,
      continuity: "core",
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        yield* Layer.buildWithScope(Database.layer({ path: file }, { token: "first-token" }), scope)
        // Simulate a successor replacing the sidecar before first-token's finalizer runs.
        yield* Effect.promise(() => fs.writeFile(ownerFile, successor, { mode: 0o600 }))
        yield* Scope.close(scope, Exit.void)
      }).pipe(Effect.provideService(Global.Service, Global.make({ data: dir }))),
    )

    expect(await fs.exists(ownerFile)).toBe(true)
    expect(await fs.readFile(ownerFile, "utf8")).toBe(successor)
  })

  test("refuses to clobber a foreign unparseable .owner.json sidecar", async () => {
    const dir = await makeArtifactDir("db-guard-foreign-owner-")
    const file = path.join(dir, "opencode.db")
    const created = await openDatabase(file, dir, { token: "tok-init" })
    expect(Exit.isSuccess(created)).toBe(true)
    const ownerFile = file + ".owner.json"
    const sentinel = "FOREIGN-OWNER-SENTINEL"
    await fs.writeFile(ownerFile, sentinel, { mode: 0o600 })
    const before = statSync(ownerFile)

    const exit = await openDatabase(file, dir, { token: "tok-second" })

    expect(Exit.isFailure(exit)).toBe(true)
    expect(statSync(ownerFile).ino).toBe(before.ino)
    expect(await fs.readFile(ownerFile, "utf8")).toBe(sentinel)
  })

  test("creates a brand-new database once exclusively and reopens a validated OpenCode DB", async () => {
    const dir = await makeArtifactDir("db-guard-legit-")
    const file = path.join(dir, "opencode.db")

    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.insert(KVTable).values({ key: "guard/ok", value: "v1" }).run()
      }).pipe(
        Effect.provide(Database.layer({ path: file }, { token: "tok-1" })),
        Effect.scoped,
        Effect.provideService(Global.Service, Global.make({ data: dir })),
      ),
    )

    const value = await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        return (yield* db.get<{ value: string }>(sql`SELECT value FROM kv WHERE key = 'guard/ok'`))?.value
      }).pipe(
        Effect.provide(Database.layer({ path: file }, { token: "tok-2" })),
        Effect.scoped,
        Effect.provideService(Global.Service, Global.make({ data: dir })),
      ),
    )

    expect(JSON.parse(value ?? "null")).toBe("v1")
  })

  test("reopens and migrates a validated legacy V1 OpenCode database with __drizzle_migrations provenance", async () => {
    const dir = await makeArtifactDir("db-guard-legacy-v1-")
    const file = path.join(dir, "opencode.db")
    const legacy = new Sqlite(file)
    legacy.run(`
      CREATE TABLE project (
        id text PRIMARY KEY,
        worktree text NOT NULL,
        vcs text,
        name text,
        icon_url text,
        icon_color text,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        time_initialized integer,
        sandboxes text NOT NULL
      )
    `)
    legacy.run(`
      CREATE TABLE session (
        id text PRIMARY KEY,
        project_id text NOT NULL,
        parent_id text,
        slug text NOT NULL,
        directory text NOT NULL,
        title text NOT NULL,
        version text NOT NULL,
        share_url text,
        summary_additions integer,
        summary_deletions integer,
        summary_files integer,
        summary_diffs text,
        revert text,
        permission text,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        time_compacting integer,
        time_archived integer
      )
    `)
    legacy.run(`
      CREATE TABLE message (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      )
    `)
    legacy.run(`
      CREATE TABLE part (
        id text PRIMARY KEY,
        message_id text NOT NULL,
        session_id text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      )
    `)
    legacy.run(`
      CREATE TABLE permission (
        project_id text PRIMARY KEY,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      )
    `)
    legacy.run(`
      CREATE TABLE todo (
        session_id text NOT NULL,
        content text NOT NULL,
        status text NOT NULL,
        priority text NOT NULL,
        position integer NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        PRIMARY KEY (session_id, position)
      )
    `)
    legacy.run(`
      CREATE TABLE session_share (
        session_id text PRIMARY KEY,
        id text NOT NULL,
        secret text NOT NULL,
        url text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL
      )
    `)
    legacy.run(`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text, created_at integer)`)
    legacy.run(
      `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('', ?)`,
      [Date.UTC(2026, 0, 27, 22, 23, 53)],
    )
    legacy.close()

    const exit = await openDatabase(file, dir, { token: "tok-legacy-v1" })
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  test("refuses creating a fresh database when any orphan DB group sibling exists (-wal, -shm, -journal, .owner.json, staged owner, temp, dangling symlink, hardlink)", async () => {
    const suffixes = [
      "-wal",
      "-shm",
      "-journal",
      ".owner.json",
      ".owner.1234-staged.json",
      ".tmp",
    ]
    for (const suffix of suffixes) {
      const dir = await makeArtifactDir("db-guard-orphan-")
      const file = path.join(dir, "opencode.db")
      const sibling = file + suffix
      const sentinel = `ORPHAN-SENTINEL${suffix}\n`
      await fs.writeFile(sibling, sentinel, { mode: 0o644 })
      const before = statSync(sibling)

      const exit = await openDatabase(file, dir, { token: "tok-orphan" })

      expect(Exit.isFailure(exit), `must refuse orphan ${suffix}`).toBe(true)
      expect(await fs.exists(file), `must not create main DB when orphan ${suffix} exists`).toBe(false)
      const after = statSync(sibling)
      expect(after.ino).toBe(before.ino)
      expect(after.size).toBe(before.size)
      if (process.platform !== "win32") expect(after.mode & 0o777).toBe(before.mode & 0o777)
      expect(await fs.readFile(sibling, "utf8")).toBe(sentinel)
    }

    if (process.platform !== "win32") {
      // Dangling symlink at -wal must refuse before creating main DB.
      const symDir = await makeArtifactDir("db-guard-orphan-dangling-")
      const symFile = path.join(symDir, "opencode.db")
      const symWal = symFile + "-wal"
      await fs.symlink(path.join(symDir, "nonexistent-wal-target"), symWal)
      const symExit = await openDatabase(symFile, symDir, { token: "tok-orphan-sym" })
      expect(Exit.isFailure(symExit)).toBe(true)
      expect(await fs.exists(symFile)).toBe(false)
      expect((await fs.lstat(symWal)).isSymbolicLink()).toBe(true)

      // Hardlinked orphan -wal (nlink > 1) must refuse before creating main DB.
      const hlDir = await makeArtifactDir("db-guard-orphan-hardlink-")
      const hlFile = path.join(hlDir, "opencode.db")
      const hlWal = hlFile + "-wal"
      const hlOther = path.join(hlDir, "other-wal-link")
      await fs.writeFile(hlOther, "HARDLINK-ORPHAN-WAL\n", { mode: 0o644 })
      await fs.link(hlOther, hlWal)
      const before = statSync(hlWal)
      const hlExit = await openDatabase(hlFile, hlDir, { token: "tok-orphan-hl" })
      expect(Exit.isFailure(hlExit)).toBe(true)
      expect(await fs.exists(hlFile)).toBe(false)
      expect(statSync(hlWal).ino).toBe(before.ino)
      expect(await fs.readFile(hlWal, "utf8")).toBe("HARDLINK-ORPHAN-WAL\n")
    }
  })
})
