export * as RouteOverride from "./route-override.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

/** `avoid` takes a target out of rotation, `prefer` favours it, `allow-over-budget` lets it run past
 * its soft budget. Mirrors `ModelRouteOverrides.Action` in core, which owns the stored file. */
export const Action = Schema.Literals(["avoid", "prefer", "allow-over-budget"]).annotate({
  identifier: "RouteOverride.Action",
})
export type Action = typeof Action.Type

/** A recurring time window attached to an override, in the canonical shape core's
 * `ModelRouteSchedule` stores. The resolved `excludedWindows` objects are server-internal
 * and are not carried on the wire. */
export interface Window extends Schema.Schema.Type<typeof Window> {}
export const Window = Schema.Struct({
  daysOfWeek: optional(Schema.Array(Schema.Number)),
  daysOfMonth: optional(Schema.Array(Schema.Number)),
  start: optional(Schema.String),
  end: optional(Schema.String),
  timezone: optional(Schema.String),
  dates: optional(Schema.Array(Schema.String)),
  excludeDates: optional(Schema.Array(Schema.String)),
  excludeWindows: optional(Schema.Array(Schema.String)),
  from: optional(Schema.Number),
  until: optional(Schema.Number),
}).annotate({ identifier: "RouteOverride.Window" })

/** One stored route override, exactly as core's `ModelRouteOverrides` keeps it in
 * `route-overrides.json`. An entry must carry `until` or a `schedule` and name at least one
 * provider or model pattern; the server validates with core's parse before storing, so a
 * malformed entry is rejected instead of being silently widened or ignored by routing. */
export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: Schema.String,
  action: Action,
  providers: Schema.Array(Schema.String),
  models: Schema.Array(Schema.String),
  routes: Schema.Array(Schema.String),
  fixed: Schema.Boolean,
  factor: optional(Schema.Number),
  weight: optional(Schema.Number),
  schedule: optional(Window),
  until: optional(Schema.Number),
  text: Schema.String,
  source: Schema.Literals(["user", "interpreter"]),
  createdAt: Schema.Number,
  /** How OpenChamber's sentence interpreter describes this override in the settings UI.
   * An interpreter-created override carries a human summary; a hand-written one leaves it
   * out. Core stores it beside the override so the server's read surface does not drop it
   * (round-tripping through the API must not lose the sentence that produced the rule, #2491). */
  summary: optional(Schema.String),
  /** The clarifying question key and the answer option this override came from, when the
   * sentence was applied through a follow-up question. Undoing the rule records the choice
   * as corrected against the route-feedback log, so the pair must survive the API round-trip. */
  origin: optional(
    Schema.Struct({
      key: Schema.String,
      option: Schema.String,
    }),
  ),
}).annotate({ identifier: "RouteOverride.Info" })
