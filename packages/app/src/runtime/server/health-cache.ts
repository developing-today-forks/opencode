import type { ServerProbeResult } from "./health-machine"

const cacheMs = 750

/** Hard bound on retained probe entries; beyond it the oldest settled entries are evicted. */
export const maxHealthCacheEntries = 32

export type HealthCacheEntry = {
  at: number
  fetch: typeof globalThis.fetch
  promise: Promise<ServerProbeResult>
  settled: boolean
}

export type HealthProbeCache = Map<string, HealthCacheEntry>

export function createHealthProbeCache(): HealthProbeCache {
  return new Map()
}

// `at` is when the probe started, then when it answered: a probe that hangs is shared only briefly.
// Entries live in insertion order, so the first settled entries are the oldest. Expired entries are
// dropped on sight and settled entries are evicted oldest-first past the bound, so endpoints that
// are never probed again (re-resolved plugin servers, edited or removed servers) cannot retain
// their credentials, fetch references and settled promises for the renderer's lifetime. In-flight
// entries are never evicted: dropping one would start a duplicate probe for the same endpoint.
export function probeHealthCached(
  cache: HealthProbeCache,
  key: string,
  fetch: typeof globalThis.fetch,
  probe: () => Promise<ServerProbeResult>,
) {
  const now = Date.now()
  const hit = cache.get(key)

  if (hit && hit.fetch === fetch && now - hit.at < cacheMs) return hit.promise

  // An expired or foreign-fetch entry is never reused; drop it instead of leaving it retained.
  if (hit) cache.delete(key)

  const entry: HealthCacheEntry = { at: now, fetch, promise: probe(), settled: false }
  entry.promise = entry.promise.finally(() => {
    entry.settled = true
    if (cache.get(key) === entry) entry.at = Date.now()
    prune(cache, Date.now())
  })
  cache.set(key, entry)
  prune(cache, now)

  return entry.promise
}

function prune(cache: HealthProbeCache, now: number) {
  for (const [key, entry] of cache) {
    if (entry.settled && now - entry.at >= cacheMs) cache.delete(key)
  }

  while (cache.size > maxHealthCacheEntries) {
    let evicted = false
    for (const [key, entry] of cache) {
      if (!entry.settled) continue
      cache.delete(key)
      evicted = true
      break
    }
    if (!evicted) return
  }
}
