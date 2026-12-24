export * as Database from "./database.js"

import { EffectDrizzleSqlite } from "./drizzle.js"
import { retainWal, sqliteLayer } from "#sqlite"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { SqlClient } from "effect/sql"
import { Global } from "@opencode/util/global"
import { ProtectedPaths } from "@opencode/util/protected-paths"
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { chmod, realpath } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { basename, dirname, isAbsolute, join, resolve } from "path"
import { DatabaseDamage } from "./damage.js"
import { DatabaseMigration } from "./migration.js"
import { DatabaseOwner } from "./owner.js"
import { DatabasePreflight } from "./preflight.js"
import { randomUUID } from "node:crypto"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8")

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export const Options = Schema.Struct({
  path: Schema.optional(Schema.String),
  exclusive: Schema.optional(Schema.Boolean),
})
export type Options = typeof Options.Type

export class ForeignDatabaseError extends Schema.TaggedError<ForeignDatabaseError>()("Database.ForeignDatabaseError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `Refusing to open database ${this.path}: ${this.reason}`
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/storage/Database") {}

// The bootstrap lock is scoped to the database being built, never to this
// module: on workerd every Durable Object in an isolate shares module state, and
// releasing a shared semaphore resumes the waiting object's fiber inside the
// releasing object's I/O context, where its first storage call is rejected as
// cross-object I/O.
// Only a database file the user opens imports their legacy auth.json; in-memory and injected databases belong to
// embedders and tests, which must not pick up the user's credentials. File-backed databases also retain their WAL
// on close after SQLite damage so recovery keeps the uncheckpointed frames.
interface DatabaseFile {
  readonly filename: string
  readonly retainWal?: (filename: string) => void
}

interface BackendCapabilities {
  readonly supportsTuningPragmas: boolean
  readonly supportsForeignKeyToggle: boolean
}

const databaseLayer = (
  lock: Effect.Effect<Semaphore.Semaphore>,
  file?: DatabaseFile,
  // Every bundled backend (bun, node, turso) supports both; workerd is detected as a Durable Object below.
  capabilities: BackendCapabilities = { supportsTuningPragmas: true, supportsForeignKeyToggle: true },
  owner?: { readonly filename: string; readonly token: string; readonly url?: () => string | undefined },
  checkSchema = file !== undefined,
) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      // An injected Durable Object client may run under a non-workerd module condition in tests.
      const durableObject = EffectDrizzleSqlite.managesTransactionsNatively(client)
      // Fail-stop: after the first corruption or I/O error every statement is rejected, so the server stops
      // accepting work it can't persist instead of running on as if healthy. See damage.ts.
      const statementGuard = yield* DatabaseDamage.guard(file?.filename ?? ":memory:", {
        client,
        retainWal: file?.retainWal,
        lockConnection: capabilities.supportsTuningPragmas && !durableObject,
      })
      const db = yield* EffectDrizzleSqlite.makeWithDefaults({ guard: statementGuard })

      if (capabilities.supportsTuningPragmas && !durableObject) {
        // Set before requireSchema and journal_mode so reads and the journal switch wait out a predecessor's lock.
        yield* db.run("PRAGMA busy_timeout = 5000")
      }
      // Run requireSchema before PRAGMA journal_mode = WAL, owner-table DDL, or migrations so a refused
      // rollback-journal file receives zero header writes. Database.layer opens its read-write connection with
      // disableWAL so this switch is the only one; an injected client may already have switched on open.
      if (checkSchema && !durableObject) {
        yield* DatabasePreflight.requireSchema(db, file?.filename ?? ":client:")
      }
      if (capabilities.supportsTuningPragmas && !durableObject) {
        yield* db.run("PRAGMA journal_mode = WAL")
        yield* db.run("PRAGMA synchronous = NORMAL")
        yield* db.run("PRAGMA cache_size = -64000")
      }
      // Durable Object SQLite always enforces foreign keys and rejects the pragma.
      if (capabilities.supportsForeignKeyToggle && !durableObject) yield* db.run("PRAGMA foreign_keys = ON")

      const semaphore = yield* lock
      yield* semaphore.withPermit(
        Effect.gen(function* () {
          if (owner && !durableObject) {
            yield* DatabaseOwner.acquire(db, owner.filename, owner.token, owner.url?.()).pipe(Effect.orDie)
          }
          yield* DatabaseMigration.apply(db, { legacyCredentials: file !== undefined })
        }),
      )

      return { db }
    }).pipe(Effect.orDie),
  )

// Two instances over one file bootstrap the same schema, so file databases
// share a lock per path. Each in-memory database is its own connection.
const locks = new Map<string, Semaphore.Semaphore>()

function lockFor(filename: string) {
  const existing = locks.get(filename)
  if (existing) return existing
  const lock = Semaphore.makeUnsafe(1)
  locks.set(filename, lock)
  return lock
}

function findOrphanGroupSibling(filename: string): string | undefined {
  const dir = dirname(filename)
  const base = basename(filename)
  for (const suffix of ["-wal", "-shm", "-journal", ".owner.json"]) {
    const candidate = filename + suffix
    try {
      lstatSync(candidate)
      return candidate
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
    }
  }
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
  for (const entry of entries) {
    if (entry === base) continue
    if (entry.startsWith(`${base}-`) || entry.startsWith(`${base}.`)) {
      return join(dir, entry)
    }
  }
  return undefined
}

function tryCreateExclusive(filename: string): boolean {
  let mainExists = true
  try {
    lstatSync(filename)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") mainExists = false
    else throw error
  }
  if (!mainExists) {
    const orphan = findOrphanGroupSibling(filename)
    if (orphan !== undefined) {
      throw new ForeignDatabaseError({
        path: filename,
        reason: `missing main database file but found pre-existing database group sibling ${orphan}; refusing to create a fresh database over orphan WAL/journal/owner/temp state`,
      })
    }
  }
  try {
    closeSync(openSync(filename, "wx", 0o600))
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false
    throw error
  }
}

function checkPreExistingFileHeader(filename: string, exclusive: boolean): void {
  if (exclusive) {
    throw new ForeignDatabaseError({
      path: filename,
      reason: "exclusive creation requested but file already exists",
    })
  }
  ProtectedPaths.assertNotAliased(filename, "database file")
  for (const suffix of ["-wal", "-shm", "-journal", ".owner.json"]) {
    ProtectedPaths.assertNotAliased(filename + suffix, `database sidecar (${suffix})`)
  }
  const info = statSync(filename)
  if (info.size === 0) {
    throw new ForeignDatabaseError({
      path: filename,
      reason: "pre-existing database file is empty (0 bytes); refusing to bootstrap over a pre-existing or truncated file",
    })
  }
  const header = Buffer.alloc(SQLITE_HEADER.length)
  const fd = openSync(filename, "r")
  let bytesRead = 0
  try {
    bytesRead = readSync(fd, header, 0, SQLITE_HEADER.length, 0)
  } finally {
    closeSync(fd)
  }
  if (bytesRead < SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
    throw new ForeignDatabaseError({
      path: filename,
      reason: "file does not begin with a valid SQLite 3 header",
    })
  }
}

export function layer(
  options: Options = { path: ":memory:" },
  runtime?: { readonly token: string; readonly url?: () => string | undefined },
) {
  return Layer.unwrap(
    Effect.gen(function* () {
      // Issue #2492 spike: OPENCODE_DB_ENGINE=turso swaps the database backend to
      // TursoDB (the Rust SQLite rewrite) behind this same seam. The module is
      // imported lazily so its native driver loads only when selected; the
      // default backend and its capability flags are unchanged otherwise.
      const turso =
        process.env.OPENCODE_DB_ENGINE === "turso"
          ? yield* Effect.promise(() => import("./sqlite.turso.js"))
          : undefined
      const backendLayer = turso?.sqliteLayer ?? sqliteLayer
      const capabilities = turso
        ? {
            supportsTuningPragmas: turso.supportsTuningPragmas,
            supportsForeignKeyToggle: turso.supportsForeignKeyToggle,
          }
        : undefined
      const filename = options.path ?? ":memory:"
      if (filename === ":memory:") {
        return databaseLayer(Semaphore.make(1), undefined, capabilities).pipe(
          Layer.provide(backendLayer({ filename })),
        )
      }

      const file = isAbsolute(filename) ? filename : join((yield* Global.Service).data, filename)
      const lockKey = ProtectedPaths.canonical(resolve(file))
      const fileLock = lockFor(lockKey)

      // Serialize pre-open exclusive create / read-only validation AND initial RW bootstrap
      // against concurrent same-process opens so one caller creates + bootstraps while any
      // concurrent second caller waits and then sees a validated OpenCode DB.
      return Layer.effect(
        Service,
        fileLock.withPermit(
          Effect.gen(function* () {
            const created = yield* Effect.gen(function* () {
              const made = yield* Effect.try({
                try: () => tryCreateExclusive(file),
                catch: (cause) => cause,
              }).pipe(Effect.orDie)
              if (made) return true

              // Pre-existing file: zero-write validation BEFORE any RW open, chmod, WAL, or owner DDL.
              yield* Effect.try({
                try: () => checkPreExistingFileHeader(file, options.exclusive === true),
                catch: (cause) => cause,
              }).pipe(Effect.orDie)

              const canonicalExisting = yield* Effect.promise(() => realpath(file))
              // A WAL-mode copy with no -wal/-shm fails SQLITE_CANTOPEN on plain readonly open
              // because SQLite refuses to create -shm read-only. Using a file URI with immutable=1
              // when no -wal exists reads the main file with zero sidecar creation or disk writes.
              const readOnlyTarget =
                !turso && !existsSync(canonicalExisting + "-wal")
                  ? `${pathToFileURL(canonicalExisting).href}?mode=ro&immutable=1`
                  : canonicalExisting
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const roDb = yield* makeDatabase
                  yield* roDb.run("PRAGMA busy_timeout = 5000")
                  const provenance = yield* DatabaseMigration.validateProvenance(roDb, { checkApplicationId: true })
                  if (provenance !== "owned") {
                    const reason =
                      provenance === "empty"
                        ? "pre-existing SQLite file has no OpenCode schema or migration provenance"
                        : provenance.reason
                    return yield* Effect.die(new ForeignDatabaseError({ path: canonicalExisting, reason }))
                  }
                  if (runtime) {
                    yield* DatabaseOwner.verifyReadOnly(roDb, canonicalExisting, runtime.token)
                  }
                }).pipe(Effect.provide(backendLayer({ filename: readOnlyTarget, readonly: true, disableWAL: true }))),
              ).pipe(Effect.orDie)
              return false
            })

            const canonical = yield* Effect.promise(() => realpath(file))
            const releaseActiveDb = ProtectedPaths.registerActiveDatabase(canonical)
            yield* Effect.addFinalizer(() => Effect.sync(releaseActiveDb))
            if (created) yield* Effect.promise(() => restrictToOwner(canonical))

            const buildRw = databaseLayer(
              Semaphore.make(1),
              // TursoDB keeps its own WAL layout, which a bun:sqlite or node:sqlite connection must not open.
              { filename: canonical, retainWal: turso ? undefined : retainWal },
              capabilities,
              runtime ? { ...runtime, filename: canonical } : undefined,
            ).pipe(
              Layer.provide(backendLayer({ filename: canonical, disableWAL: true })),
              // Re-tighten after connection open so sidecars materialized on open (e.g. TursoDB WAL, #2505)
              // are owner-only too; only runs after exclusive creation or validated OpenCode DB open.
              Layer.tap(() => Effect.promise(() => restrictToOwner(canonical))),
            )
            const context = yield* Layer.build(buildRw)
            return Context.get(context, Service)
          }),
        ),
      )
    }),
  )
}

// SQLite creates new sidecars with the database's mode, but does not tighten existing sidecars.
// Windows relies on the user profile directory's inherited ACLs instead of POSIX modes.
export async function restrictToOwner(filename: string, platform: NodeJS.Platform = process.platform) {
  // Opening and closing an existing database can release another connection's POSIX locks.
  // Create missing files exclusively (wx) before canonicalization, including on Windows;
  // only POSIX mode tightening is platform-specific.
  tryCreateExclusive(filename)
  if (platform === "win32") return
  await chmod(filename, 0o600)
  await Promise.all(
    [`${filename}-wal`, `${filename}-shm`].map((file) =>
      chmod(file, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      }),
    ),
  )
}

// The database service over an injected SqlClient, for runtimes that receive
// database storage instead of opening a filesystem path. Any client provided
// here still goes through the pragma guards, requireSchema and migrations; Global is required
// because migrations may read it (the v1 import). The lock is created per build
// because every Durable Object builds this layer over its own storage.
export const layerFromClient: Layer.Layer<Service, never, SqlClient.SqlClient | Global.Service> = databaseLayer(
  Semaphore.make(1),
  undefined,
  undefined,
  undefined,
  true,
)

export function configured(options?: Options, runtime?: { readonly url?: () => string | undefined }) {
  // Location graphs share their runtime's build memo. A fresh build of the
  // same route-layer plan must get a different owner, not reuse its old token.
  const tokens = new WeakMap<object, string>()
  const owned = runtime
    ? Layer.fromBuildMemo((memo, scope) => {
        const token = tokens.get(memo) ?? randomUUID()
        tokens.set(memo, token)
        return Layer.buildWithMemoMap(layer(options, { ...runtime, token }), memo, scope)
      })
    : layer(options)
  return makeGlobalNode({ service: Service, layer: owned, deps: [Global.node] })
}

/** `configured`, but over an injected SqlClient layer instead of a filesystem path. */
export function configuredClient(client: Layer.Layer<SqlClient.SqlClient>) {
  return makeGlobalNode({
    service: Service,
    layer: layerFromClient.pipe(Layer.provide(client)),
    deps: [Global.node],
  })
}

export const node = configured({ path: ":memory:" })
