export * as Database from "./database.js"

import { EffectDrizzleSqlite } from "./drizzle.js"
import { sqliteLayer } from "#sqlite"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import type { SqlClient } from "effect/sql"
import { Global } from "@opencode/util/global"
import { closeSync, existsSync, openSync } from "node:fs"
import { chmod } from "node:fs/promises"
import { isAbsolute, join } from "path"
import { DatabaseMigration } from "./migration.js"
import { DatabaseOwner } from "./owner.js"
import { realpath } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export const Options = Schema.Struct({
  path: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@opencode/storage/Database") {}

// The bootstrap lock is scoped to the database being built, never to this
// module: on workerd every Durable Object in an isolate shares module state, and
// releasing a shared semaphore resumes the waiting object's fiber inside the
// releasing object's I/O context, where its first storage call is rejected as
// cross-object I/O.
// Only a database file the user opens imports their legacy auth.json; in-memory and injected databases belong to
// embedders and tests, which must not pick up the user's credentials.
interface BackendCapabilities {
  readonly supportsTuningPragmas: boolean
  readonly supportsForeignKeyToggle: boolean
}

const databaseLayer = (
  lock: Effect.Effect<Semaphore.Semaphore>,
  legacyCredentials = false,
  // Every bundled backend (bun, node, turso) supports both; workerd is detected as a Durable Object below.
  capabilities: BackendCapabilities = { supportsTuningPragmas: true, supportsForeignKeyToggle: true },
  owner?: { readonly filename: string; readonly token: string; readonly url?: () => string | undefined },
) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = yield* makeDatabase
      // An injected Durable Object client may run under a non-workerd module condition in tests.
      const durableObject = EffectDrizzleSqlite.managesTransactionsNatively(db.$client)

      if (capabilities.supportsTuningPragmas && !durableObject) {
        // Set before journal_mode, so the journal switch waits out a lock a predecessor still holds.
        yield* db.run("PRAGMA busy_timeout = 5000")
        yield* db.run("PRAGMA journal_mode = WAL")
        yield* db.run("PRAGMA synchronous = NORMAL")
        yield* db.run("PRAGMA cache_size = -64000")
      }
      // Durable Object SQLite always enforces foreign keys and rejects the pragma.
      if (capabilities.supportsForeignKeyToggle && !durableObject) yield* db.run("PRAGMA foreign_keys = ON")
      if (owner && !durableObject)
        yield* DatabaseOwner.acquire(db, owner.filename, owner.token, owner.url?.()).pipe(Effect.orDie)
      const semaphore = yield* lock
      yield* semaphore.withPermit(DatabaseMigration.apply(db, { legacyCredentials }))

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
      const provide = (filename: string) =>
        databaseLayer(
          filename === ":memory:" ? Semaphore.make(1) : Effect.succeed(lockFor(filename)),
          filename !== ":memory:",
          turso
            ? {
                supportsTuningPragmas: turso.supportsTuningPragmas,
                supportsForeignKeyToggle: turso.supportsForeignKeyToggle,
              }
            : undefined,
          runtime && filename !== ":memory:" ? { ...runtime, filename } : undefined,
        ).pipe(Layer.provide((turso?.sqliteLayer ?? sqliteLayer)({ filename })))
      const filename = options.path ?? ":memory:"
      if (filename === ":memory:") return provide(filename)
      const file = isAbsolute(filename) ? filename : join((yield* Global.Service).data, filename)
      yield* Effect.promise(() => restrictToOwner(file))
      // TursoDB materializes its WAL file on open, after the pre-open chmod
      // above, with the process umask instead of the database's mode (#2505).
      // Re-tighten after the connection is built so sidecars created at open
      // time are owner-only too; a no-op on backends that inherit the mode.
      const canonical = yield* Effect.promise(() => realpath(file))
      return provide(canonical).pipe(Layer.tap(() => Effect.promise(() => restrictToOwner(canonical))))
    }),
  )
}

// SQLite creates new sidecars with the database's mode, but does not tighten existing sidecars.
// Windows relies on the user profile directory's inherited ACLs instead of POSIX modes.
export async function restrictToOwner(filename: string, platform: NodeJS.Platform = process.platform) {
  // Opening and closing an existing database can release another connection's POSIX locks.
  // Create missing files synchronously before canonicalization, including on Windows;
  // only POSIX mode tightening is platform-specific.
  if (!existsSync(filename)) closeSync(openSync(filename, "a", 0o600))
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
// here still goes through the pragma guards and migrations; Global is required
// because migrations may read it (the v1 import). The lock is created per build
// because every Durable Object builds this layer over its own storage.
export const layerFromClient: Layer.Layer<Service, never, SqlClient.SqlClient | Global.Service> = databaseLayer(
  Semaphore.make(1),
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
