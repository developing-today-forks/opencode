import { Database } from "@opencode/core/database/database"
import { ModelRouteLog } from "@opencode/core/model-route-log"
import { Effect } from "effect"

/** `route.attribution` in the `server.experimental` group: per-message route attribution for one
 * session, read from the server's own routing ledger (#2961). */
export const makeRouteAttribution = Effect.gen(function* () {
  const { db } = yield* Database.Service

  return (query: { readonly session: string }) =>
    Effect.gen(function* () {
      const messages = yield* ModelRouteLog.sessionAttribution(db, query.session).pipe(Effect.orDie)
      return { data: messages }
    })
})
