import { expect } from "bun:test"
import path from "node:path"
import { Cause, Effect, Exit, Layer } from "effect"
import { HttpServer } from "effect/http"
import { Database as CoreDatabase } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const options = (database: string) => ({
  hostname: "127.0.0.1",
  port: 0,
  password: "secret",
  app: { version: "test-version" },
  database: { path: database },
  models: { fetch: false },
})

it.live(
  "a database another connection holds during boot opens once the lock clears",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-server-busy-")
      const file = path.join(tmp.path, "opencode.db")
      // Bootstrap a valid OpenCode database first so provenance validation passes when reopening.
      // Force GC so bun:sqlite finalizes cached prepared statements from bootstrap before `holder` takes EXCLUSIVE.
      yield* Effect.scoped(
        Layer.build(CoreDatabase.layer({ path: file })).pipe(
          Effect.provideService(Global.Service, Global.make({ data: tmp.path })),
        ),
      )
      yield* Effect.sync(() => Bun.gc(true))
      // An exclusive lock makes a new connection's first statement fail as busy, like a predecessor still closing.
      // The lock lives in another process, as a predecessor's would: SQLite's busy wait blocks the thread that
      // opens the database, so an in-process holder could not release its lock until that wait gave up.
      const holder = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `const { Database } = require("bun:sqlite")
const db = new Database(${JSON.stringify(file)})
db.run("PRAGMA locking_mode = EXCLUSIVE")
db.query("select count(*) from sqlite_master").get()
console.log("locked")
await Bun.sleep(1000)
db.close()`,
        ],
        stdout: "pipe",
      })
      const reader = holder.stdout.getReader()
      const first = yield* Effect.promise(() => reader.read())
      expect(new TextDecoder().decode(first.value)).toContain("locked")

      const server = yield* ServerProcess.start<never, never>(options(file))
      expect(yield* Effect.promise(() => holder.exited)).toBe(0)

      const info = yield* Effect.promise(() =>
        fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
          headers: { authorization: `Basic ${btoa("opencode:secret")}` },
        }),
      )
      expect(info.status).toBe(200)
    }),
  30_000,
)

it.live("a database file that is not a database fails boot with its own error", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-server-corrupt-")
    const file = path.join(tmp.path, "opencode.db")
    yield* Effect.promise(() => Bun.write(file, "x".repeat(4096)))

    const exit = yield* ServerProcess.start<never, never>(options(file)).pipe(Effect.exit)

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) return
    const error = Cause.squash(exit.cause)
    expect(error).toBeInstanceOf(CoreDatabase.ForeignDatabaseError)
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("x".repeat(4096))
  }),
)
