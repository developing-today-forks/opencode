import { DateTime, Option, Schema } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath, RelativePath } from "../schema.js"
import { SessionCwdStore } from "./cwd-store.js"
import { SessionSide } from "./side.js"
import { SessionSchema } from "./schema.js"
import type { SessionTable } from "./sql.js"
import { PersistedRevert } from "@opencode/schema/session-revert"
import { Money } from "@opencode/schema/money"
import type { ModelUsage } from "../model-usage.js"

const decodeRevert = Schema.decodeUnknownOption(PersistedRevert)

/** Shared by session reads and live usage publication: a subtotal is never a complete charge. */
export const authoritativeCost = (usage: AuthoritativeUsage) => ({
  cost: usage.unknownCostRequests === 0 ? Money.USD.make(usage.costUsd) : null,
  knownCost: Money.USD.make(usage.costUsd),
  unknownCostRequests: usage.unknownCostRequests,
  cacheSavings: Money.USD.make(usage.cacheSavedUsd),
  tokens: {
    input: usage.input,
    output: usage.output,
    reasoning: usage.reasoning,
    cache: { read: usage.cacheRead, write: usage.cacheWrite },
  },
})

/**
 * A stored revert value decoded to Revert, or undefined when it matches neither persisted shape. A
 * truncated write, a hand-edited DB, or a future shape makes the strict decoder throw ParseError, and
 * fromRow runs synchronously inside SessionStore.get/list, so one non-conforming row would brick every
 * read of the session (opencode#2893). An undecodable revert reads as absent instead, mirroring the
 * timestamp `representable` fallback below.
 */
const representableRevert = (value: unknown) => Option.getOrUndefined(decodeRevert(value))

export type AuthoritativeUsage = {
  readonly costUsd: number
  readonly unknownCostRequests: number
  readonly cacheSavedUsd: number
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** The largest epoch-millisecond magnitude a JavaScript Date can hold (ECMA-262 time value range). */
const maxEpochMillis = 8_640_000_000_000_000

/**
 * A stored epoch-millisecond column as a DateTime, or undefined when the value can't be one. Legacy or
 * corrupt rows can hold a non-integer or out-of-range number (written before boundary validation), and
 * DateTime.makeUnsafe throws on those, which would brick every read of the session (opencode#2820, #2870).
 */
const representable = (millis: number | null) =>
  millis === null || !Number.isInteger(millis) || Math.abs(millis) > maxEpochMillis
    ? undefined
    : DateTime.makeUnsafe(millis)

/**
 * A required timestamp: its own value when representable, else its sibling's (created and updated stand in
 * for each other), else the epoch, so a session with a corrupt row still reads and sorts as oldest.
 */
const required = (own: DateTime.Utc | undefined, sibling: DateTime.Utc | undefined) =>
  own ?? sibling ?? DateTime.makeUnsafe(0)

/**
 * A required stored timestamp as a DateTime that tolerates corrupt rows the way fromRow does: the value
 * itself when a Date can hold it, else its sibling column's, else the epoch. Display readers (session
 * search/list/read) format stored columns directly, so they share this instead of calling
 * DateTime.makeUnsafe on raw columns and defecting the whole read on one poison row (opencode#2927).
 */
export const tolerantRequiredTime = (own: number, sibling?: number) =>
  required(representable(own), sibling === undefined ? undefined : representable(sibling))

export function fromRow(
  row: typeof SessionTable.$inferSelect,
  authoritative?: AuthoritativeUsage,
  serving?: ModelUsage.LastServing | null,
): SessionSchema.Info {
  const created = representable(row.time_created)
  const updated = representable(row.time_updated)
  return SessionSchema.Info.make({
    id: row.id,
    projectID: row.project_id,
    title: row.title ?? undefined,
    parentID: row.parent_id ?? undefined,
    fork:
      row.fork_session_id && row.fork_boundary
        ? {
            sessionID: row.fork_session_id,
            boundary: row.fork_boundary,
          }
        : undefined,
    agent: row.agent ?? undefined,
    model: row.model
      ? {
          id: Model.ID.make(row.model.id),
          providerID: Provider.ID.make(row.model.providerID),
          variant: Model.VariantID.make(row.model.variant ?? "default"),
        }
      : undefined,
    cost: Money.USD.make(row.cost),
    costAuthoritative: authoritative ? authoritativeCost(authoritative) : undefined,
    route_usage: serving
      ? {
          lastServing: {
            leaf: serving.leaf,
            providerID: Provider.ID.make(serving.providerID),
            modelID: Model.ID.make(serving.modelID),
            variant: serving.variant === null ? null : Model.VariantID.make(serving.variant),
            routeID: serving.routeID,
            outcome: serving.outcome,
            attemptedLeaf: serving.attemptedLeaf,
            failedOver: serving.failedOver,
            failedOverTo: serving.failedOverTo,
            hedged: serving.hedged,
            timeStarted: serving.timeStarted,
          },
        }
      : undefined,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: {
        read: row.tokens_cache_read,
        write: row.tokens_cache_write,
      },
    },
    location: {
      directory: AbsolutePath.make(row.directory),
      workspaceID: row.workspace_id ?? undefined,
    },
    subpath: row.path ? RelativePath.make(row.path) : undefined,
    metadata: SessionSide.readStored(SessionCwdStore.readStored(row.metadata).metadata).metadata,
    subagentPolicy: row.subagent_policy ?? undefined,
    permissions: row.permission ?? undefined,
    detached: row.detached ? true : undefined,
    revert: row.revert ? representableRevert(row.revert) : undefined,
    outcome: row.idle_outcome ?? undefined,
    time: {
      created: required(created, updated),
      updated: required(updated, created),
      busy: representable(row.time_busy),
      idle: representable(row.time_idle),
      viewed: representable(row.time_viewed),
      archived: representable(row.time_archived),
    },
  })
}
