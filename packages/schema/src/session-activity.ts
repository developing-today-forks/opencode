export * as SessionActivity from "./session-activity.js"

import { Schema } from "effect"
import { NonNegativeInt } from "./schema.js"

export const NameCount = Schema.Struct({
  name: Schema.String,
  count: NonNegativeInt,
}).annotate({ identifier: "SessionActivity.NameCount" })
export type NameCount = typeof NameCount.Type

export const Sessions = Schema.Struct({
  total: NonNegativeInt,
  roots: NonNegativeInt,
  subs: NonNegativeInt,
}).annotate({ identifier: "SessionActivity.Sessions" })
export type Sessions = typeof Sessions.Type

/** Session/tool activity aggregates for one window, in the exact shape the pm-stack aggregator
 * computes by opening opencode.db directly (developing-today/code#17163): per-name tool-call
 * counts, per-skill call counts, the raw shell commands that mention fleet (the aggregator
 * regex-extracts fleet subcommands from these itself), session totals split by root/sub, and the
 * user-turn count. */
export const Info = Schema.Struct({
  tools: Schema.Array(NameCount),
  skills: Schema.Array(NameCount),
  fleetShellCommands: Schema.Array(Schema.String),
  sessions: Sessions,
  userTurns: NonNegativeInt,
}).annotate({ identifier: "SessionActivity.Info" })
export type Info = typeof Info.Type
