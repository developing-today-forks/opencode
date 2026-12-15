import path from "node:path"
import os from "node:os"
import { realpath, readFile, symlink } from "node:fs/promises"
import { expect } from "bun:test"
import { Cause, Context, Effect, Exit, Layer, Scope } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { ProcessIdentity } from "@opencode/util/process-identity"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const open = (file: string, token: string) =>
  Layer.build(Database.layer({ path: file }, { token }).pipe(Layer.provide(Global.layerWith({}))))

for (const fixture of [
  {
    name: "another host",
    value: { token: "foreign", host: os.hostname() + "-other", pid: process.pid },
    message: "already owned",
  },
  { name: "invalid owner metadata", value: { token: "invalid" }, message: "Invalid database owner record" },
  {
    name: "invalid birth metadata",
    value: {
      token: "corrupt",
      host: os.hostname(),
      pid: process.pid,
      identity: { bootId: "unreadable", startTime: "unreadable" },
    },
    message: "already owned",
  },
])
  it.live(`fails closed for ${fixture.name}`, () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped("database-owner-invalid-")).path
      const file = path.join(directory, "shared.db")
      yield* Effect.scoped(open(file, "initialize"))
      const context = yield* Layer.build(Database.layer({ path: file }).pipe(Layer.provide(Global.layerWith({}))))
      const db = Context.get(context, Database.Service).db
      yield* db
        .run(sql`INSERT INTO _runtime_database_owner (key,value) VALUES ('server',${JSON.stringify(fixture.value)})`)
        .pipe(Effect.orDie)
      const result = yield* Effect.scoped(open(file, "contender")).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        expect(Cause.pretty(result.cause)).toContain(fixture.message)
        if (fixture.name === "another host") {
          expect(Cause.pretty(result.cause)).toContain("first stop all runtimes")
          expect(Cause.pretty(result.cause)).toContain("_runtime_database_owner")
        }
      }
    }).pipe(Effect.scoped),
  )

// Oracle: canonicalization must succeed for a fresh database before SQLite opens
// it on every platform; skipping POSIX chmod on Windows must not skip creation.
it.live("prepares a missing Windows database file before canonicalizing it", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("database-owner-windows-")).path
    const file = path.join(directory, "fresh.db")
    yield* Effect.promise(() => Database.restrictToOwner(file, "win32"))
    expect(yield* Effect.promise(() => realpath(file))).toBe(file)
  }).pipe(Effect.scoped),
)

// Oracle: a live unrelated PID cannot keep a claim from an earlier boot or
// earlier process birth. A matching live birth continues to block takeover.
for (const changed of ["bootId", "startTime"] as const)
  it.live(`reclaims a reused live PID when ${changed} differs`, () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped("database-owner-reused-")).path
      const file = path.join(directory, "shared.db")
      const current = yield* Effect.promise(() => ProcessIdentity.read(process.pid))
      expect(current.bootId).toBeTruthy()
      expect(current.startTime).toBeTruthy()
      yield* Effect.scoped(open(file, "initialize"))
      const context = yield* Layer.build(Database.layer({ path: file }).pipe(Layer.provide(Global.layerWith({}))))
      const db = Context.get(context, Database.Service).db
      const prior =
        changed === "bootId"
          ? current.bootId?.includes("T")
            ? "2000-01-01T00:00:00.000Z"
            : "00000000-0000-0000-0000-000000000000"
          : /^\d+$/.test(current.startTime ?? "")
            ? "1"
            : current.startTime?.includes("T")
              ? "2000-01-01T00:00:00.000Z"
              : "Sat Jan 1 00:00:00 2000"
      expect(current[changed]).not.toBe(prior)
      const stale = {
        token: "previous",
        host: os.hostname(),
        pid: process.pid,
        identity: { ...current, [changed]: prior },
      }
      yield* db
        .run(sql`INSERT INTO _runtime_database_owner (key,value) VALUES ('server',${JSON.stringify(stale)})`)
        .pipe(Effect.orDie)
      yield* Effect.scoped(
        open(file, "successor").pipe(
          Effect.tap(() =>
            Effect.promise(async () => {
              const record = JSON.parse(await readFile(file + ".owner.json", "utf8"))
              expect(record).toMatchObject({ token: "successor", pid: process.pid, identity: current })
            }),
          ),
        ),
      )
      expect(process.kill(process.pid, 0)).toBe(true)
    }).pipe(Effect.scoped),
  )

// Oracle: process death, not elapsed time or a missed heartbeat, permits takeover.
it.live("holds ownership across processes and recovers after the owner dies", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("database-owner-process-")).path
    const file = path.join(directory, "shared.db")
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/database-owner-worker.ts"), file, "first"], {
          env: process.env,
          stdout: "pipe",
          stderr: "pipe",
        }),
      ),
      (child) =>
        Effect.promise(async () => {
          child.kill()
          await child.exited
        }),
    )
    const reader = child.stdout.getReader()
    const ready = yield* Effect.promise(async () => {
      let text = ""
      while (!text.includes("owned\n")) {
        const part = await reader.read()
        if (part.done) throw new Error("Owner worker exited before acquiring the database")
        text += new TextDecoder().decode(part.value)
      }
      return text
    })
    expect(ready).toContain("owned\n")
    reader.releaseLock()
    const record = JSON.parse(yield* Effect.promise(() => readFile(file + ".owner.json", "utf8")))
    expect(record).toMatchObject({ pid: child.pid, host: os.hostname(), token: "first" })
    const competing = yield* Effect.scoped(open(file, "second")).pipe(Effect.exit)
    expect(Exit.isFailure(competing)).toBe(true)
    if (process.platform !== "win32") {
      // A paused owner cannot renew a heartbeat, but is still alive and may resume tools.
      process.kill(child.pid, "SIGSTOP")
      expect(Exit.isFailure(yield* Effect.scoped(open(file, "paused-contender")).pipe(Effect.exit))).toBe(true)
    }
    // No graceful finalizer: stale database row and sidecar survive SIGKILL.
    child.kill("SIGKILL")
    yield* Effect.promise(() => child.exited)
    yield* Effect.scoped(
      open(file, "successor").pipe(
        Effect.tap(() =>
          Effect.promise(async () => {
            const next = JSON.parse(await readFile(file + ".owner.json", "utf8"))
            expect(next).toMatchObject({ token: "successor", pid: process.pid })
          }),
        ),
      ),
    )
  }).pipe(Effect.scoped),
)

it.live("refuses symlink aliases and releases ownership only with the owning scope", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("database-owner-scope-")).path
    const file = path.join(directory, "shared.db")
    const alias = path.join(directory, "alias.db")
    const ownerScope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(ownerScope, Exit.void))
    yield* open(file, "first").pipe(Effect.provideService(Scope.Scope, ownerScope))
    yield* Effect.promise(() => symlink(file, alias))
    expect(yield* Effect.promise(() => realpath(alias))).toBe(file)
    // Symlinked database paths are refused even with the same runtime token.
    expect(Exit.isFailure(yield* Effect.scoped(open(alias, "different-runtime")).pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* Effect.scoped(open(alias, "first")).pipe(Effect.exit))).toBe(true)
    // An instance inside the same runtime shares its token and must not release the runtime's claim.
    yield* Effect.scoped(open(file, "first"))
    expect(Exit.isFailure(yield* Effect.scoped(open(file, "still-refused")).pipe(Effect.exit))).toBe(true)
    yield* Scope.close(ownerScope, Exit.void)
    yield* Effect.scoped(open(file, "replacement"))
  }).pipe(Effect.scoped),
)
