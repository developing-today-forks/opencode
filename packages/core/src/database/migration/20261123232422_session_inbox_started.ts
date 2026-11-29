import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261123232422_session_inbox_started",
  up(tx) {
    return Effect.gen(function* () {
      // BISECT NO-OP: registration-only probe (opencode#2775)
    })
  },
}

export default migration
