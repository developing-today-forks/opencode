import { Database } from "@opencode/core/database/database"
import { ModelRouteLog } from "@opencode/core/model-route-log"
import { ModelRouteOverrides } from "@opencode/core/model-route-overrides"
import { InvalidCursorError, InvalidRequestError } from "@opencode/protocol/errors"
import { Effect, Option, Schema } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"

const DAY_MS = 24 * 3_600_000

/** Ledger nulls are absent fields on the wire (the schema's optional fields). */
const attempt = (row: Effect.Success<ReturnType<typeof ModelRouteLog.filteredAttempts>>[number]) => ({
  ...row,
  sessionID: row.sessionID ?? undefined,
  variant: row.variant ?? undefined,
  errorTag: row.errorTag ?? undefined,
  errorCode: row.errorCode ?? undefined,
  errorStatus: row.errorStatus ?? undefined,
  errorMessage: row.errorMessage ?? undefined,
  retryable: row.retryable ?? undefined,
  hedged: row.hedged ?? undefined,
  firstTokenMs: row.firstTokenMs ?? undefined,
  responseMs: row.responseMs ?? undefined,
  tokensPerSecond: row.tokensPerSecond ?? undefined,
  tokensInput: row.tokensInput ?? undefined,
  tokensOutput: row.tokensOutput ?? undefined,
  tokensReasoning: row.tokensReasoning ?? undefined,
  tokensCacheRead: row.tokensCacheRead ?? undefined,
  tokensCacheWrite: row.tokensCacheWrite ?? undefined,
  costUsd: row.costUsd ?? undefined,
  cacheSavingsUsd: row.cacheSavingsUsd ?? undefined,
})

const decision = (row: Effect.Success<ReturnType<typeof ModelRouteLog.filteredDecisions>>[number]) => ({
  ...row,
  sessionID: row.sessionID ?? undefined,
  chosen: row.chosen ?? undefined,
  detail: row.detail ?? undefined,
})

const AttemptCursorInput = Schema.Struct({ timeStarted: Schema.Number, id: Schema.Number })
const decodeAttemptCursor = Schema.decodeUnknownOption(Schema.fromJsonString(AttemptCursorInput))

/** The wire form of a ModelRouteLog.AttemptCursor: opaque base64url JSON, so a reader treats
 * it as a token and only this handler interprets it. */
const attemptCursor = {
  encode(anchor: ModelRouteLog.AttemptCursor) {
    return Buffer.from(JSON.stringify({ timeStarted: anchor.timeStarted, id: anchor.id })).toString("base64url")
  },
  decode(input: string) {
    return decodeAttemptCursor(Buffer.from(input, "base64url").toString("utf8"))
  },
}

export const RouteHandler = HttpApiBuilder.group(Api, "server.route", (handlers) =>
  handlers
    .handle(
      "route.override.list",
      Effect.fn(function* () {
        return { data: ModelRouteOverrides.current() }
      }),
    )
    .handle(
      "route.override.add",
      Effect.fn(function* (ctx) {
        // Core's parse is the canonical validator — the same one routing applies when it
        // reads the store. An entry it drops (no expiry and no schedule, no provider or
        // model named, a malformed scope list) is rejected here instead of being stored
        // where routing would silently ignore or widen it.
        const parsed = ModelRouteOverrides.parse({ overrides: [ctx.payload] })
        const item = parsed.find((entry) => entry.id === ctx.payload.id)
        if (!item)
          return yield* new InvalidRequestError({
            message: `Route override is malformed and was not stored: ${ctx.payload.id}`,
          })
        // Routing cannot resolve excludeWindows names yet (no window map is passed when an
        // override is evaluated), so such an override would never apply. Refuse it instead.
        if (item.schedule?.excludeWindows?.length)
          return yield* new InvalidRequestError({
            message: `Route override names excludeWindows, which cannot be resolved yet, and was not stored: ${ctx.payload.id}`,
          })
        // One clock read for both the expiry check and the write: the store's save() drops
        // entries that are already expired, so a later read could silently drop the entry
        // after a 200 answer.
        const now = Date.now()
        if (item.until !== undefined && item.until <= now)
          return yield* new InvalidRequestError({
            message: `Route override is already expired and was not stored: ${ctx.payload.id}`,
          })
        ModelRouteOverrides.add(item, now)
        return { data: ModelRouteOverrides.current() }
      }),
    )
    .handle(
      "route.override.remove",
      Effect.fn(function* (ctx) {
        ModelRouteOverrides.remove(ctx.params.overrideID)
        return HttpApiSchema.NoContent.make()
      }),
    )
    .handle(
      "route.attempt.list",
      Effect.fn(function* (ctx) {
        const decoded = ctx.query.cursor
          ? (Option.getOrUndefined(attemptCursor.decode(ctx.query.cursor)) ??
            (yield* new InvalidCursorError({ message: "Invalid cursor" })))
          : undefined
        const db = (yield* Database.Service).db
        const page = yield* ModelRouteLog.filteredAttemptsPage(db, {
          since: ctx.query.since ?? Date.now() - DAY_MS,
          until: ctx.query.until,
          providerID: ctx.query.provider,
          modelID: ctx.query.model,
          sessionID: ctx.query.session,
          routeID: ctx.query.route,
          limit: ctx.query.limit,
          cursor: decoded,
        }).pipe(Effect.orDie)
        return {
          data: page.rows.map(attempt),
          cursor: { next: page.next ? attemptCursor.encode(page.next) : undefined },
        }
      }),
    )
    .handle(
      "route.attempt.stats",
      Effect.fn(function* (ctx) {
        const db = (yield* Database.Service).db
        const since = ctx.query.since ?? Date.now() - DAY_MS
        const until = ctx.query.until
        const targets = yield* ModelRouteLog.targetTotals(db, since, until).pipe(Effect.orDie)
        const hedges = yield* ModelRouteLog.hedgeAccuracy(db, since, undefined, until).pipe(Effect.orDie)
        const errors = yield* ModelRouteLog.routeStatsErrors(db, since, until).pipe(Effect.orDie)
        const coverage = yield* ModelRouteLog.ledgerCoverage(db, since, until).pipe(Effect.orDie)
        return {
          data: {
            targets: targets.map(target => ({
              ...target,
              costUsd: target.unknownCostRequests === 0 ? target.costUsd : null,
              knownCostUsd: target.costUsd,
            })),
            hedges,
            errors,
            coverage: coverage ?? {
              attempts: 0,
              providers: 0,
              models: 0,
              sessions: 0,
              routes: 0,
              first: null,
              last: null,
            },
          },
        }
      }),
    )
    .handle(
      "route.attempt.rollup",
      Effect.fn(function* (ctx) {
        const group = (ctx.query.group ?? "")
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
        const unknown = group.filter((part) => !ModelRouteLog.ROLLUP_DIMENSIONS.includes(part as never))
        if (unknown.length > 0)
          return yield* new InvalidRequestError({
            message: `Unknown rollup dimension: ${unknown.join(", ")}. Use provider, model, variant or credential.`,
          })
        const db = (yield* Database.Service).db
        const rows = yield* ModelRouteLog.attemptRollup(db, {
          since: ctx.query.since ?? Date.now() - DAY_MS,
          until: ctx.query.until,
          bucket: ctx.query.bucket,
          group: group as ModelRouteLog.RollupDimension[],
          clock: ctx.query.clock,
        }).pipe(Effect.orDie)
        return { data: rows }
      }),
    )
    .handle(
      "route.decision.list",
      Effect.fn(function* (ctx) {
        const db = (yield* Database.Service).db
        const rows = yield* ModelRouteLog.filteredDecisions(db, {
          since: ctx.query.since ?? Date.now() - DAY_MS,
          until: ctx.query.until,
          routeID: ctx.query.route,
          limit: ctx.query.limit,
        }).pipe(Effect.orDie)
        return { data: rows.map(decision) }
      }),
    ),
)
