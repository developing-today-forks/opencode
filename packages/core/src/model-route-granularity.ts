export * as ModelRouteGranularity from "./model-route-granularity.js"

/**
 * Learned bench granularity (code#10367 design points 3–4, Drew 2026-11-14).
 *
 * Design point 2 seeds a traffic bench's granularity by failure class: quota
 * and plan-wall failures bench a model at once; request-shape, timeout, 5xx,
 * rate-limit and auth failures bench only the effort that errored. That seed
 * is a guess about the door, and this learner is how the guess earns or loses
 * confidence from the `route_attempt` history — which already records
 * provider, model, variant, outcome and error, so no new instrumentation is
 * owed. It tracks traffic-class evidence only: quota and plan-wall failures
 * already bench at model scope by class, so they are neither evidence for
 * nor against effort concordance, and callers never report them here.
 *
 * Promotion (point 3) is deliberately hard to earn. Attempts are grouped
 * into windows of `windowMs` (the route layer's network correlation window).
 * A window is CONCORDANT when two or more distinct efforts of one model were
 * tried in it and every one failed — no success anywhere in the window. A
 * window with a success in it is DISCORDANT. A window that tried a single
 * effort is no evidence either way: one effort failing alone says nothing
 * about its siblings. After `minWindows` consecutive concordant windows a
 * (provider, model) key promotes from effort to model granularity, and a
 * provider whose windows are concordant across two or more distinct models
 * promotes from model to provider granularity — the evidence the
 * simultaneity bench (`providerCooldownUntil` in model-route.ts) consumes,
 * per provider instead of one global threshold.
 *
 * Demotion (point 4) is the opposite: instant, on the first counterexample.
 * Any success at a finer granularity while a coarser level stands — an
 * effort of a promoted model serving, any model of a promoted provider
 * serving — drops the key back to the finer level, records the demotion,
 * and zeroes the concordance count, so re-promotion needs a fresh sample.
 * A "100% of the time" claim dies on its first exception, by construction.
 *
 * Credentials stay separate (point 5): observations may come from
 * credential-served attempts — the door's effort behaviour is the door's —
 * but nothing here ever widens a per-credential bench; the route layer
 * applies a promotion only on the credential-free path.
 *
 * State is process-local, like the health maps it advises. Rebuilding it
 * after a restart is a fold of recorded attempts through `learn` (with
 * `observationFromRow` classifying the stored rows); the live tracker in
 * model-route.ts is fed by `failed` / `completed` as attempts settle.
 */

export type Level = "effort" | "model" | "provider"

/** One settled attempt, reduced to the fields the learner reads. Only
 * traffic-class failures and successes are ever observed; see the header. */
export interface Observation {
  readonly providerID: string
  readonly model: string
  /** The served effort; an unnamed effort reads as "default", the traffic
   * key's own convention. */
  readonly variant?: string
  readonly outcome: "success" | "failure"
  readonly time: number
}

/** One key's learned state, as the route-health surface reports it: the
 * level in force, the evidence behind it, and how often the first
 * counterexample has knocked it back down. Model keys range over
 * effort|model; provider keys over model|provider. */
export interface Entry {
  readonly key: string
  readonly level: Level
  readonly concordantWindows: number
  readonly windows: number
  readonly demotions: number
  readonly lastDemotionAt?: number
}

/** One instant demotion (point 4): which key fell, from which level to
 * which, and when the counterexample landed. */
export interface Demotion {
  readonly key: string
  readonly from: "model" | "provider"
  readonly to: "effort" | "model"
  readonly time: number
}

export interface Snapshot {
  readonly models: Entry[]
  readonly providers: Entry[]
  readonly demotions: Demotion[]
}

export interface Options {
  readonly windowMs?: number
  readonly minWindows?: number
}

/** The correlation window attempts are grouped into: the route layer's
 * network window, the span its other cross-target verdicts already use. */
export const DEFAULT_WINDOW_MS = 30_000
/** Consecutive concordant windows a key must show before it promotes: the
 * minimum sample Drew's rule asks for. One window is an incident; three in
 * a row, with no counterexample, is a pattern. */
export const DEFAULT_MIN_WINDOWS = 3

const KEY_LIMIT = 5_000
const DEMOTION_LIMIT = 100

interface Window {
  readonly start: number
  readonly failed: Set<string>
  succeeded: boolean
}

interface KeyState {
  level: Level
  concordant: number
  windows: number
  demotions: number
  lastDemotionAt?: number
  open?: Window
}

export interface Tracker {
  observe(observation: Observation): void
  /** The granularity a (provider, model) key has earned: "model" once
   * promoted, "effort" otherwise. Passing `now` first closes a window the
   * clock has already ended, so a promotion earned by elapsed time is read
   * without waiting for the next attempt. */
  modelLevel(providerID: string, model: string, now?: number): "effort" | "model"
  /** The granularity a provider has earned: "provider" once promoted,
   * "model" otherwise. Same lazy window close as `modelLevel`. */
  providerLevel(providerID: string, now?: number): "model" | "provider"
  snapshot(now?: number): Snapshot
  reset(): void
}

export const create = (options?: Options): Tracker => {
  const windowMs = options?.windowMs ?? DEFAULT_WINDOW_MS
  const minWindows = options?.minWindows ?? DEFAULT_MIN_WINDOWS
  const models = new Map<string, KeyState>()
  const providers = new Map<string, KeyState>()
  const demotions: Demotion[] = []

  const entryFor = (map: Map<string, KeyState>, key: string, level: Level) => {
    const current = map.get(key) ?? { level, concordant: 0, windows: 0, demotions: 0 }
    map.delete(key)
    map.set(key, current)
    while (map.size > KEY_LIMIT) map.delete(map.keys().next().value!)
    return current
  }

  /** Closes the open window, if one stands: counts it, then judges it. A
   * window a success touched is discordant and zeroes the run; a window
   * where two or more distinct units were tried and all failed is
   * concordant and extends it — promotion is the caller's to apply, since
   * each map promotes to a different level. A single-unit window is no
   * evidence and leaves the run untouched. */
  const closeWindow = (state: KeyState) => {
    const open = state.open
    if (!open) return
    state.open = undefined
    state.windows += 1
    if (open.succeeded) state.concordant = 0
    else if (open.failed.size >= 2) state.concordant += 1
  }

  const closeIfExpired = (state: KeyState, now: number, promoteTo: Level) => {
    if (state.open && now - state.open.start > windowMs) {
      closeWindow(state)
      if (state.concordant >= minWindows) state.level = promoteTo
    }
  }

  const observeFailure = (
    map: Map<string, KeyState>,
    key: string,
    base: Level,
    promoteTo: Level,
    unit: string,
    time: number,
  ) => {
    const state = entryFor(map, key, base)
    closeIfExpired(state, time, promoteTo)
    if (!state.open) state.open = { start: time, failed: new Set(), succeeded: false }
    state.open.failed.add(unit)
  }

  const observeSuccess = (map: Map<string, KeyState>, key: string, promoted: Level, demotedTo: Level, time: number) => {
    const state = map.get(key)
    if (!state) return
    // Point 4: a success at a finer granularity while the coarser level
    // stands is the counterexample — demote instantly, record it, and make
    // re-promotion earn a fresh sample. The open window dies with the
    // claim it was evidencing.
    if (state.level === promoted) {
      state.level = demotedTo
      state.concordant = 0
      state.demotions += 1
      state.lastDemotionAt = time
      state.open = undefined
      demotions.push({ key, from: promoted as "model" | "provider", to: demotedTo as "effort" | "model", time })
      while (demotions.length > DEMOTION_LIMIT) demotions.shift()
      return
    }
    if (state.open) state.open.succeeded = true
  }

  const observe = (observation: Observation) => {
    const modelKey = `${observation.providerID}/${observation.model}`
    if (observation.outcome === "failure") {
      observeFailure(models, modelKey, "effort", "model", observation.variant ?? "default", observation.time)
      observeFailure(providers, observation.providerID, "model", "provider", observation.model, observation.time)
    } else {
      observeSuccess(models, modelKey, "model", "effort", observation.time)
      observeSuccess(providers, observation.providerID, "provider", "model", observation.time)
    }
  }

  const modelLevel = (providerID: string, model: string, now?: number): "effort" | "model" => {
    const state = models.get(`${providerID}/${model}`)
    if (!state) return "effort"
    if (now !== undefined) closeIfExpired(state, now, "model")
    return state.level === "model" ? "model" : "effort"
  }

  const providerLevel = (providerID: string, now?: number): "model" | "provider" => {
    const state = providers.get(providerID)
    if (!state) return "model"
    if (now !== undefined) closeIfExpired(state, now, "provider")
    return state.level === "provider" ? "provider" : "model"
  }

  const toEntry = (key: string, state: KeyState): Entry => ({
    key,
    level: state.level,
    concordantWindows: state.concordant,
    windows: state.windows,
    demotions: state.demotions,
    ...(state.lastDemotionAt !== undefined ? { lastDemotionAt: state.lastDemotionAt } : {}),
  })

  const snapshot = (now?: number): Snapshot => {
    if (now !== undefined) {
      for (const state of models.values()) closeIfExpired(state, now, "model")
      for (const state of providers.values()) closeIfExpired(state, now, "provider")
    }
    return {
      models: [...models.entries()]
        .map(([key, state]) => toEntry(key, state))
        .toSorted((a, b) => a.key.localeCompare(b.key)),
      providers: [...providers.entries()]
        .map(([key, state]) => toEntry(key, state))
        .toSorted((a, b) => a.key.localeCompare(b.key)),
      demotions: [...demotions],
    }
  }

  const reset = () => {
    models.clear()
    providers.clear()
    demotions.length = 0
  }

  return { observe, modelLevel, providerLevel, snapshot, reset }
}

/** Folds recorded observations into a tracker: the shape of the acceptance
 * fixtures, and of a restart rebuild over stored `route_attempt` rows. */
export const learn = (observations: Iterable<Observation>, options?: Options): Tracker => {
  const tracker = create(options)
  for (const observation of observations) tracker.observe(observation)
  return tracker
}

/** One stored `route_attempt` row, reduced to the fields classification
 * reads (the table's own column names). */
export interface AttemptRow {
  readonly provider_id: string
  readonly model_id: string
  readonly variant?: string | null
  readonly outcome: string
  readonly error_status?: number | null
  /** The provider's rate-limit/quota payload, when the error carried one:
   * a row that carries it failed on quota, which seeds at model scope by
   * class and is not learner evidence. */
  readonly quota?: unknown
  readonly time_started: number
}

/** Classifies a stored attempt row for the learner. Successes are
 * counterexamples-in-waiting and always count. Failures and timeouts count
 * as traffic evidence — the classes point 2 seeds at effort granularity.
 * Everything else is not evidence: quota failures (they bench at model
 * scope already), interrupted and hedged-out attempts (the target never
 * gave a verdict), and resolution failures (no target was attempted). */
export const observationFromRow = (row: AttemptRow): Observation | undefined => {
  if (row.outcome === "success")
    return {
      providerID: row.provider_id,
      model: row.model_id,
      ...(row.variant ? { variant: row.variant } : {}),
      outcome: "success",
      time: row.time_started,
    }
  if (row.outcome !== "failure" && row.outcome !== "timeout") return undefined
  if (row.quota !== undefined && row.quota !== null) return undefined
  return {
    providerID: row.provider_id,
    model: row.model_id,
    ...(row.variant ? { variant: row.variant } : {}),
    outcome: "failure",
    time: row.time_started,
  }
}
