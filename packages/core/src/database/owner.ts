export * as DatabaseOwner from "./owner.js"

import os from "node:os"
import { rename, rm, writeFile } from "node:fs/promises"
import { and, eq } from "drizzle-orm"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect, Option, Schema } from "effect"
import type { Scope } from "effect"
import type { Database } from "./database.js"
import { ProcessIdentity } from "@opencode/util/process-identity"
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
const dead = async (owner: Info) => {
  if (owner.host !== os.hostname()) return false
  if (ProcessIdentity.differs(owner.identity, await ProcessIdentity.read(owner.pid))) return true
  try {
    process.kill(owner.pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

export const acquire = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  filename: string,
  token: string,
  url?: string,
): Effect.fn.Return<void, InUseError, Scope.Scope> {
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
    if (!(yield* Effect.promise(() => dead(parsed.value))))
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
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => rm(filename + ".owner.json", { force: true })).pipe(
      Effect.ensuring(
        db
          .delete(OwnerTable)
          .where(and(eq(OwnerTable.key, KEY), eq(OwnerTable.value, owner)))
          .run()
          .pipe(Effect.orDie),
      ),
    ),
  )
  // Discovery contains no credential. Clients must authenticate with their own
  // existing managed credential or OPENCODE_PASSWORD, never learn one from this file.
  const temporary = filename + ".owner." + owner.token + ".json"
  yield* Effect.acquireUseRelease(
    Effect.promise(async () => {
      await writeFile(temporary, JSON.stringify(owner), { mode: 0o600 })
      return temporary
    }),
    (file) => Effect.promise(() => rename(file, filename + ".owner.json")),
    (file) => Effect.promise(() => rm(file, { force: true })),
  )
})
