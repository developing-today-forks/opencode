// Run under real Node (bundled with the "node" condition so #sqlite resolves to sqlite.node.ts). Opens the database
// through Database.layer, writes uncheckpointed WAL frames, trips the fail-stop guard on a corrupted page, closes the
// layer, then lets the process exit on its own (no process.exit) so Node's own teardown runs.
import path from "node:path"
import { sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { Database } from "@opencode/core/database/database"
import { StorageFailure } from "@opencode/core/database/storage-failure"
import { Global } from "@opencode/util/global"

const filename = process.argv[2]!

const exit = await Effect.runPromiseExit(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`CREATE TABLE _after (value TEXT)`)
    const corrupt = yield* db.all(sql`SELECT * FROM _probe`).pipe(Effect.flip)
    return StorageFailure.message(Cause.die(corrupt))
  }).pipe(
    Effect.provide(Database.layer({ path: filename })),
    Effect.scoped,
    Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
  ),
)

console.log(JSON.stringify({ runtime: "Bun" in globalThis ? "bun" : "node", outcome: Exit.isSuccess(exit) ? exit.value : String(Cause.squash(exit.cause)) }))
