import { Database } from "@opencode/core/database/database"
import { SessionActivity } from "@opencode/core/session/activity"
import { Effect } from "effect"

/** `session.activity` in the `server.experimental` group: session/tool activity aggregates for a
 * window, read from the server's own session tables (#2967). */
export const makeSessionActivity = Effect.gen(function* () {
  const { db } = yield* Database.Service

  return (query: { readonly since: number; readonly until?: number }) =>
    Effect.gen(function* () {
      const data = yield* SessionActivity.activity(db, query).pipe(Effect.orDie)
      return { data }
    })
})
