export * as DatabaseOwner from "./owner.js"

import os from "node:os"
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises"
import { and, eq, sql } from "drizzle-orm"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect, Option, Schema } from "effect"
import type { Scope } from "effect"
import type { Database } from "./database.js"
import { DatabaseDamage } from "./damage.js"
import { ProcessIdentity } from "@opencode/util/process-identity"
import { ProtectedPaths } from "@opencode/util/protected-paths"

// Runtime coordination is not session data and must exist before application
// migrations can run. Both the bootstrap DDL and queries live at this one boundary.
const OwnerTable = sqliteTable("_runtime_database_owner", {
  key: text().primaryKey(),
  value: text({ mode: "json" }).$type<Info>().notNull(),
})

const KEY = "server"
export const Info = Schema.Struct({
  token: Schema.String,
  host: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  url: Schema.optional(Schema.String),
  continuity: Schema.optional(Schema.Literal("core")),
  identity: Schema.optional(Schema.Struct({ bootId: Schema.String, startTime: Schema.String })),
})
export type Info = typeof Info.Type
const decode = Schema.decodeUnknownOption(Info)

export class InUseError extends Schema.TaggedError<InUseError>()("Database.InUseError", {
  path: Schema.String,
  owner: Info,
}) {
  override get message() {
    return (
      `Database ${this.path} is already owned by server PID ${this.owner.pid} on ${this.owner.host}` +
      (this.owner.url ? ` at ${this.owner.url}` : " (embedded server)") +
      ". Attach to that server; refusing to start a second runtime. " +
      "If hostname or process identity cannot be verified, first stop all runtimes using this file, then remove only its 'server' row from _runtime_database_owner and its adjacent .owner.json file before retrying."
    )
  }
}

// A missed heartbeat is not proof of death: a suspended process may resume tools.
// Local file databases keep ownership until release or proven same-host death.
// Boot identity and process birth distinguish reboot and PID reuse from the
// original live owner. Network filesystems/cross-host sharing remain unsupported.
export const isDead = async (owner: Info) => {
  if (owner.host !== os.hostname()) return false
  if (ProcessIdentity.differs(owner.identity, await ProcessIdentity.read(owner.pid))) return true
  try {
    process.kill(owner.pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

async function inspectSidecar(filename: string, token?: string): Promise<{ readonly conflict?: Info; readonly error?: Error }> {
  const sidecar = filename + ".owner.json"
  try {
    ProtectedPaths.assertNotAliased(sidecar, "database owner sidecar")
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  const text = await readFile(sidecar, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (text === undefined) return {}
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return {
      error: new Error(`Foreign or malformed database owner sidecar ${sidecar}; refusing to overwrite`),
    }
  }
  const parsed = decode(raw)
  if (Option.isNone(parsed)) {
    return {
      error: new Error(`Invalid database owner sidecar ${sidecar}; refusing to overwrite`),
    }
  }
  if (token !== undefined && parsed.value.token === token) return {}
  if (await isDead(parsed.value)) return {}
  return { conflict: parsed.value }
}

/**
 * Read-only ownership pre-check before opening an existing database read-write or switching WAL.
 * Rejects live competing owners and invalid/foreign owner records or sidecars with zero writes.
 */
export const verifyReadOnly = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  filename: string,
  token?: string,
): Effect.fn.Return<void, InUseError> {
  const sidecarCheck = yield* Effect.promise(() => inspectSidecar(filename, token))
  if (sidecarCheck.error) return yield* Effect.die(sidecarCheck.error)
  if (sidecarCheck.conflict) return yield* new InUseError({ path: filename, owner: sidecarCheck.conflict })

  const table = yield* db
    .get<{ name: string }>(
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_runtime_database_owner'`,
    )
    .pipe(Effect.orDie)
  if (!table) return
  const held = yield* db.select().from(OwnerTable).where(eq(OwnerTable.key, KEY)).get().pipe(Effect.orDie)
  if (!held) return
  const parsed = decode(held.value)
  if (Option.isNone(parsed))
    return yield* Effect.die(new Error(`Invalid database owner record in ${filename}; refusing unsafe recovery`))
  if (token !== undefined && parsed.value.token === token) return
  if (!(yield* Effect.promise(() => isDead(parsed.value))))
    return yield* new InUseError({ path: filename, owner: parsed.value })
})

async function removeSidecarIfOwned(filename: string, expectedToken: string): Promise<void> {
  const sidecar = filename + ".owner.json"
  try {
    const info = await lstat(sidecar)
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) return
    const text = await readFile(sidecar, "utf8")
    const parsed = decode(JSON.parse(text))
    if (Option.isNone(parsed) || parsed.value.token !== expectedToken) return
    await rm(sidecar, { force: true })
  } catch {
    // Missing, unreadable, or replaced by another owner: leave untouched.
  }
}

export const acquire = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  filename: string,
  token: string,
  url?: string,
): Effect.fn.Return<void, InUseError, Scope.Scope> {
  const sidecarCheck = yield* Effect.promise(() => inspectSidecar(filename, token))
  if (sidecarCheck.error) return yield* Effect.die(sidecarCheck.error)
  if (sidecarCheck.conflict) return yield* new InUseError({ path: filename, owner: sidecarCheck.conflict })

  const identity = yield* Effect.promise(() => ProcessIdentity.read(process.pid))
  if (!ProcessIdentity.complete(identity))
    return yield* Effect.die(
      new Error(
        `Cannot establish this process's boot/start identity for ${filename}; refusing an unverifiable database owner`,
      ),
    )
  const owner: Info = {
    token,
    host: os.hostname(),
    pid: process.pid,
    // Private discovery capability: clients must not add synthetic restart work
    // when this runtime already recovers its durable execution claims.
    continuity: "core",
    identity: { bootId: identity.bootId, startTime: identity.startTime },
    ...(url ? { url } : {}),
  }
  yield* db
    .run("CREATE TABLE IF NOT EXISTS _runtime_database_owner (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)")
    .pipe(Effect.orDie)
  const initial = yield* db
    .insert(OwnerTable)
    .values({ key: KEY, value: owner })
    .onConflictDoNothing()
    .returning({ key: OwnerTable.key })
    .get()
    .pipe(Effect.orDie)
  if (!initial) {
    const held = yield* db.select().from(OwnerTable).where(eq(OwnerTable.key, KEY)).get().pipe(Effect.orDie)
    if (!held) return yield* acquire(db, filename, token, url)
    const parsed = decode(held.value)
    if (Option.isNone(parsed))
      return yield* Effect.die(new Error(`Invalid database owner record in ${filename}; refusing unsafe recovery`))
    if (parsed.value.token === token) return
    if (!(yield* Effect.promise(() => isDead(parsed.value))))
      return yield* new InUseError({ path: filename, owner: parsed.value })
    const replaced = yield* db
      .update(OwnerTable)
      .set({ value: owner })
      .where(and(eq(OwnerTable.key, KEY), eq(OwnerTable.value, held.value)))
      .returning({ key: OwnerTable.key })
      .get()
      .pipe(Effect.orDie)
    if (!replaced) return yield* acquire(db, filename, token, url)
  }
  // Database is a dependency of all runtime services. Its finalizer runs after
  // their fibers/tools have stopped, never when the listener merely begins draining.
  // Ownership-safe cleanup: remove .owner.json ONLY if it still carries this owner's token.
  // If the fail-stop damage guard tripped during this run, skip failing shutdown on the
  // rejected owner-row DELETE so no further writes touch the damaged database.
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => removeSidecarIfOwned(filename, owner.token)).pipe(
      Effect.ensuring(
        db
          .delete(OwnerTable)
          .where(and(eq(OwnerTable.key, KEY), eq(OwnerTable.value, owner)))
          .run()
          .pipe(Effect.catchIf(DatabaseDamage.isDamagedFailure, () => Effect.void), Effect.orDie),
      ),
    ),
  )
  // Discovery contains no credential. Clients must authenticate with their own
  // existing managed credential or OPENCODE_PASSWORD, never learn one from this file.
  const temporary = filename + ".owner." + owner.token + ".json"
  yield* Effect.acquireUseRelease(
    Effect.promise(async () => {
      await writeFile(temporary, JSON.stringify(owner), { mode: 0o600, flag: "wx" })
      return temporary
    }),
    (file) =>
      Effect.promise(async () => {
        ProtectedPaths.assertNotAliased(filename + ".owner.json", "database owner sidecar")
        await rename(file, filename + ".owner.json")
      }),
    (file) => Effect.promise(() => rm(file, { force: true })),
  )
})
