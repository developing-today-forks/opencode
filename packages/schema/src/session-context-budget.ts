export * as SessionContextBudget from "./session-context-budget.js"

import { Schema } from "effect"
import { NonNegativeInt } from "./schema.js"
import { SessionID } from "./session-id.js"

const Evidence = Schema.Trim.check(Schema.isNonEmpty())

/** Host registry facts, not inherited Session metadata or a title-derived role. */
export const Role = Schema.Struct({
  lead: Schema.Boolean,
  programLead: Schema.Boolean,
  ownWorkChildren: NonNegativeInt,
}).annotate({ identifier: "SessionContextBudget.Role" })
export interface Role extends Schema.Schema.Type<typeof Role> {}

/** UNKNOWN stays explicit even when the working policy uses the approved worker fallback. */
export const Inventory = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("unknown"),
    reason: Evidence,
  }),
  Schema.Struct({
    status: Schema.Literal("known"),
    sessionID: SessionID,
    source: Evidence,
    version: Evidence,
    role: Role,
  }),
]).annotate({ identifier: "SessionContextBudget.Inventory" })
export type Inventory = typeof Inventory.Type
