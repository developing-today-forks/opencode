export * as WarmingPlugin from "./warming.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Goal } from "@opencode/schema/goal"
import { ConfigWarming } from "@opencode/schema/config/warming"
import { withoutParentSpan } from "@opencode/util/observability/tracing"
import { Cause, Clock, Data, Deferred, Duration, Effect, FiberMap, Option, Schema, Stream } from "effect"
import { Config } from "../config.js"
import { LocationServiceMap } from "../location-service-map.js"
import { ModelResolver } from "../model-resolver.js"
import { resolveModel } from "./optimize.js"

const decodeWarming = Schema.decodeUnknownOption(ConfigWarming.Warming)

const defaults = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  interval: "auto" as "auto" | Duration.Duration,
  duration: Duration.minutes(30),
}

/** `ttl` is how long the provider keeps a cache entry after the request that last sent it. */
type Settings = typeof defaults & { auto: boolean; interval: Duration.Duration; ttl: Duration.Duration }

/** Whether a session is warmed after a request, and why not. */
type Decision = Data.TaggedEnum<{
  Warm: { readonly settings: Settings }
  /** Neither the top-level `warming` nor the model's `cache.warming` turns it on. */
  Off: {}
  /** `"auto"` timing only makes sense when the provider supports explicit prompt-cache markers. */
  NoExplicitCache: {}
  /** `"auto"` timing on a cache that lasts at least `duration`, so no ping is needed before the window closes. */
  CacheOutlivesWindow: {}
  /** An explicit interval that isn't positive and shorter than a finite `duration`. */
  InvalidInterval: { readonly interval: Duration.Duration; readonly duration: Duration.Duration }
}>
const Decision = Data.taggedEnum<Decision>()

// The interval for "auto" when the model has no cache.ttl, a little under the five minutes most explicit caches last.
const fallbackInterval = Duration.minutes(4)
const fallbackTTL = Duration.minutes(5)

const SessionMetadata = Schema.Struct({
  cacheWarming: Schema.optionalKey(Schema.Struct({ enabled: Schema.Boolean, sessionID: Schema.String })),
  openchamber: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.optionalKey(Schema.String),
      work: Schema.optionalKey(Schema.Struct({ state: Schema.optionalKey(Schema.String) })),
    }),
  ),
})
const readSessionMetadata = Schema.decodeUnknownOption(SessionMetadata)

/** A session opt-in permits resumable workers, but never overrides model/config
 * policy or accepted Done/archive/delete stops. Ordinary primary turn success is not
 * accepted session completion: OpenChamber records that as work.state=done. */
export const sessionScope = (session: Session.Info, newRequest = false) => {
  const metadata = Option.getOrElse(readSessionMetadata(session.metadata ?? {}), () => ({
    cacheWarming: { enabled: false, sessionID: session.id },
    openchamber: undefined,
  }))
  // Creation/fork copies metadata. Bind an override to the exact session so a
  // parent's opt-in never silently enables warming in its one-off descendants.
  const override = metadata.cacheWarming?.sessionID === session.id ? metadata.cacheWarming.enabled : undefined
  const optedIn = override === true
  const kind = metadata.openchamber?.kind
  const oneShot =
    session.parentID !== undefined ||
    session.fork !== undefined ||
    kind === "operator-child" ||
    kind === "workflow-agent" ||
    kind === "scheduled" ||
    kind === "review" ||
    kind === "btw"
  const completed = metadata.openchamber?.work?.state === "done"
  // outcome describes the LAST execution. A fresh request may reopen a primary
  // after cancellation; its new loop waits for that request to finish and then
  // rechecks current outcome before sending a ping.
  const cancelled = !newRequest && session.outcome === "interrupted"
  return {
    optedIn,
    allowed:
      session.time.archived === undefined && !completed && (optedIn || (override !== false && !oneShot && !cancelled)),
  }
}

export const Plugin = define({
  id: "opencode.warming",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const goals = ctx.rpc(Goal.Definition)
    const goalAllows = Effect.fn("WarmingPlugin.goalAllows")(function* (sessionID: Session.ID) {
      // Best-effort warming gets a 250ms lookup budget, never an unbounded RPC.
      // This also bounds cancellation while a loop is checking native completion.
      return yield* goals.get({ sessionID }).pipe(
        Effect.timeoutOption("250 millis"),
        Effect.map((result) => Option.isSome(result) && result.value?.status !== "complete"),
        Effect.tapError((error) =>
          Effect.logWarning("stopped warming: native Goal state could not be read", { sessionID, error }),
        ),
        Effect.orElseSucceed(() => false),
      )
    })
    const resolver = yield* ModelResolver.Service
    const models = new Map<string, ModelResolver.Resolved["model"]>()
    // A model's or provider's `cache.warming` overrides the top-level `warming`.
    const decide = Effect.fn("WarmingPlugin.decide")(function* (event: SessionHooks["context"]) {
      // Warming must never fail the request it hooks, so an unreadable catalog falls back to the top-level setting.
      const selected = yield* resolveModel(ctx, event).pipe(Effect.orElseSucceed(() => undefined))
      const cache = selected?.settings?.cache
      const local = cache?.warming === undefined ? undefined : Option.getOrUndefined(decodeWarming(cache.warming))
      if (cache?.warming !== undefined && local === undefined)
        yield* Effect.logWarning("invalid cache.warming setting; using the top-level warming setting", {
          model: event.model,
        })
      const global = Config.latest(yield* config.entries(), "warming")
      if (!(local ?? global)) return Decision.Off()
      // The keep-alive prompt is only set at the top level; a model's setting changes timing.
      const settings = {
        ...defaults,
        ...(typeof global === "object" ? global : {}),
        ...(typeof local === "object" ? local : {}),
      }
      const auto = settings.interval === "auto"
      const key = `${event.model.providerID}/${event.model.id}`
      if (auto && selected && !models.has(key)) {
        const resolved = yield* resolver.resolveModel(selected).pipe(Effect.orElseSucceed(() => undefined))
        if (resolved) models.set(key, resolved.model)
      }
      const modelCache = auto ? models.get(key)?.capabilities?.cache : undefined
      const explicit = modelCache === false ? undefined : modelCache?.explicit
      if (auto && !explicit) return Decision.NoExplicitCache()
      const { duration } = settings
      const ttl = parseTTL(cache?.ttl) ?? (typeof explicit === "object" ? shortestTTL(explicit.ttl) : undefined)
      // "auto" pings at 90% of the cache's lifetime, so it lands before the cache expires.
      const interval =
        settings.interval === "auto" ? (ttl ? Duration.times(ttl, 0.9) : fallbackInterval) : settings.interval
      // The full TTL can cover the window even when the 90% interval falls inside it.
      if (auto && Duration.isFinite(duration) && Duration.isGreaterThanOrEqualTo(ttl ?? fallbackTTL, duration))
        return Decision.CacheOutlivesWindow()
      const valid =
        Duration.isFinite(duration) &&
        Duration.isGreaterThan(interval, Duration.zero) &&
        Duration.isLessThan(interval, duration)
      // Without a cache.ttl, an explicit interval longer than five minutes implies a cache that lasts at least that long.
      if (valid)
        return Decision.Warm({
          settings: { ...settings, auto, interval, ttl: ttl ?? Duration.max(fallbackTTL, interval) },
        })
      return Decision.InvalidInterval({ interval, duration })
    })

    // Each warmed session's loop. A real request replaces it, and closing the plugin interrupts them all.
    const loops = yield* FiberMap.make<Session.ID>()
    // A ping during a model request would compete with it, which stalls single-slot local models. A request runs from
    // its context or compaction hook, because `session.step.started` waits for the first response chunk, until an end
    // event completes and removes its entry.
    const running = new Map<Session.ID, Deferred.Deferred<void>>()
    // Sessions already told why automatic warming is skipped; the checks still run on every request.
    const skipped = new Map<Session.ID, "CacheOutlivesWindow" | "NoExplicitCache">()
    const stopWarming = (sessionID: Session.ID) =>
      Effect.gen(function* () {
        const request = running.get(sessionID)
        running.delete(sessionID)
        skipped.delete(sessionID)
        // Interrupt first: completing a pending request must not release an
        // overdue ping while the session is being archived or deleted.
        yield* FiberMap.remove(loops, sessionID)
        if (request) yield* Deferred.succeed(request, undefined)
      })

    // Goal emits this typed RPC event after persisting every change. Completion
    // interrupts the loop before a pending request can release an overdue ping,
    // including for an explicitly opted-in session. Active/paused/clear do not rearm.
    yield* goals.events.subscribe("changed").pipe(
      Stream.runForEach((event) =>
        event.data.goal?.status === "complete" ? stopWarming(Session.ID.make(event.data.sessionID)) : Effect.void,
      ),
      Effect.catch((error) => Effect.logWarning("native Goal warming subscription ended", { error })),
      Effect.forkScoped({ startImmediately: true }),
    )

    // The interval counts from when the latest request or ping was sent, since that is when the cache's lifetime starts.
    const warm = Effect.fnUntraced(function* (
      event: Pick<SessionHooks["context"], "sessionID" | "agent" | "model">,
      settings: Settings,
      sent: number,
    ) {
      const sessionID = event.sessionID
      const expires = sent + Duration.toMillis(settings.duration)
      while (true) {
        const due = Math.min(sent + Duration.toMillis(settings.interval), expires)
        yield* Effect.sleep(Duration.millis(due - (yield* Clock.currentTimeMillis)))
        const now = yield* Clock.currentTimeMillis
        if (now >= expires) return
        const request = running.get(sessionID)
        if (settings.auto && !request && now >= sent + Duration.toMillis(settings.ttl)) return
        if (request) {
          // Ping as soon as the request ends, unless it outlasted the cache: then a ping would only write a new one,
          // so the next real request starts warming again.
          const remaining = sent + Duration.toMillis(settings.ttl) - (yield* Clock.currentTimeMillis)
          const ended = yield* Deferred.await(request).pipe(
            Effect.timeoutOption(Duration.millis(Math.max(0, remaining))),
          )
          if (Option.isNone(ended)) return
        }

        // Current session state can change after the hook that scheduled this
        // loop. Do not generate for an archived or unreadable session.
        const current = yield* ctx.session.get({ sessionID }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("stopped warming: session state could not be read", { sessionID, error }),
          ),
          Effect.option,
        )
        if (Option.isNone(current) || !sessionScope(current.value).allowed) return
        // Config may change while an idle loop sleeps, without another context
        // hook to stop it. Recheck before spending a request, including after a
        // running request ended. Explicit model/provider opt-ins still win.
        // A fresh lightweight context avoids retaining a whole transcript and
        // bypasses resolveModel's per-context snapshot cache for this recheck.
        if ((yield* decide({ ...event, system: [], messages: [], tools: {}, options: {} }))._tag !== "Warm") return
        if (!(yield* goalAllows(sessionID))) return
        sent = yield* Clock.currentTimeMillis
        yield* Effect.logInfo("warming session", { sessionID })
        const result = yield* ctx.session
          .generate({ sessionID, prompt: settings.prompt })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("failed to warm session", { sessionID, cause }).pipe(Effect.as(undefined)),
            ),
          )
        // A ping that wrote more than it read rebuilt the cache instead of keeping it, so later pings would keep
        // paying for that. Providers that report no cache usage never count as a miss.
        if (result && result.tokens.cache.read < result.tokens.cache.write)
          return yield* Effect.logInfo("stopped warming session after a cache miss", {
            sessionID,
            read: result.tokens.cache.read,
            write: result.tokens.cache.write,
          })
      }
    })

    const hook = (tracked: boolean) => (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
        if (!sessionScope(session, tracked).allowed) return yield* stopWarming(event.sessionID)
        if (tracked && !running.has(event.sessionID)) running.set(event.sessionID, yield* Deferred.make<void>())
        const stop = FiberMap.remove(loops, event.sessionID)
        const skip = (reason: "CacheOutlivesWindow" | "NoExplicitCache") =>
          Effect.gen(function* () {
            yield* stop
            if (skipped.get(event.sessionID) === reason) return
            skipped.set(event.sessionID, reason)
            yield* Effect.logInfo(
              reason === "CacheOutlivesWindow"
                ? "not warming: the prompt cache outlives the warming window"
                : "not warming: the model does not support explicit prompt caching",
              { sessionID: event.sessionID, model: event.model },
            )
          })
        yield* Decision.$match(yield* decide(event), {
          Warm: ({ settings }) =>
            Effect.gen(function* () {
              // Our own ping runs these hooks too. Once generate exposes request metadata, tag it instead.
              if (text(event) === settings.prompt) return
              skipped.delete(event.sessionID)
              const target = { sessionID: event.sessionID, agent: event.agent, model: event.model }
              const alreadyWarming = yield* FiberMap.has(loops, target.sessionID)
              const sent = yield* Clock.currentTimeMillis
              // Track the eligibility read in the SAME scoped fiber as its timer.
              // Completion can then cancel a pending stale read, and a real
              // request never waits for this best-effort warming lookup.
              // Replacing the loop restarts the interval and the window, and cancels a ping in flight.
              yield* FiberMap.run(
                loops,
                target.sessionID,
                withoutParentSpan(
                  goalAllows(target.sessionID).pipe(
                    Effect.flatMap((allowed) => {
                      if (!allowed) return Effect.void
                      const announce = alreadyWarming
                        ? Effect.void
                        : Effect.logInfo("scheduled session warming", {
                            sessionID: target.sessionID,
                            interval: settings.interval,
                          })
                      return announce.pipe(Effect.andThen(warm(target, settings, sent)))
                    }),
                  ),
                ),
                { startImmediately: true },
              )
            }),
          Off: () => stop,
          InvalidInterval: (decision) =>
            Effect.logWarning("warming interval must be positive and shorter than a finite duration", {
              interval: decision.interval,
              duration: decision.duration,
            }).pipe(Effect.andThen(stop)),
          CacheOutlivesWindow: () => skip("CacheOutlivesWindow"),
          NoExplicitCache: () => skip("NoExplicitCache"),
        })
      })
    yield* ctx.session.hook("context", hook(true))
    yield* ctx.session.hook("compaction", hook(true))
    // Generate requests report no end, so they don't count as running.
    yield* ctx.session.hook("generate", hook(false))

    // A turn always ends with an execution event and a compaction with its own, so a request that ends without its
    // own event can't stay running past them.
    yield* ctx.event
      .subscribe({
        types: [
          "config.updated",
          "model.updated",
          "provider.updated",
          "session.step.streamed",
          "session.step.failed",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.archived",
          "session.deleted",
          "session.metadata.updated",
          "session.moved",
        ],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (
              event.type === "config.updated" ||
              event.type === "model.updated" ||
              event.type === "provider.updated"
            ) {
              models.clear()
              return
            }
            const sessionID = event.data.sessionID
            if (event.type === "session.deleted" || event.type === "session.archived")
              return yield* stopWarming(sessionID)
            // Plugin instances belong to a Location, and session.moved reaches both the source and the destination.
            // The source stops its loop so the destination's instance, which the next request schedules, is the only
            // one warming the session. The destination ignores it: a request may already be running there.
            if (event.type === "session.moved") {
              const destination = LocationServiceMap.canonical(event.data.location)
              const self = LocationServiceMap.canonical(ctx.location)
              if (destination.directory === self.directory && destination.workspaceID === self.workspaceID) return
              return yield* stopWarming(sessionID)
            }
            if (event.type === "session.execution.failed") yield* FiberMap.remove(loops, sessionID)
            if (event.type === "session.metadata.updated" || event.type === "session.execution.interrupted") {
              const session = yield* ctx.session.get({ sessionID }).pipe(Effect.option)
              if (Option.isNone(session)) return yield* stopWarming(sessionID)
              const scope = sessionScope(session.value)
              if (!scope.allowed || (event.type === "session.execution.interrupted" && !scope.optedIn))
                return yield* stopWarming(sessionID)
              if (event.type === "session.metadata.updated") return
            }
            const request = running.get(sessionID)
            running.delete(sessionID)
            if (request) yield* Deferred.succeed(request, undefined)
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})

function text(event: SessionHooks["context"]) {
  const message = event.messages.at(-1)
  if (message?.role !== "user" || message.content.length !== 1) return
  const part = message.content[0]
  return part?.type === "text" ? part.text : undefined
}

const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

function parseTTL(ttl: Provider.CacheTTL | undefined) {
  const match = ttl?.match(/^([\d.]+)(ms|s|m|h|d)$/)
  if (match) return Duration.millis(Number(match[1]) * units[match[2] as keyof typeof units])
}

function shortestTTL(ttls: ReadonlyArray<Provider.CacheTTL> | undefined) {
  return ttls?.reduce<Duration.Duration | undefined>((shortest, ttl) => {
    const parsed = parseTTL(ttl)
    if (!parsed) return shortest
    return shortest ? Duration.min(shortest, parsed) : parsed
  }, undefined)
}
