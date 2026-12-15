import { describe, expect, setSystemTime, test } from "bun:test"
import { createHealthProbeCache, maxHealthCacheEntries, probeHealthCached } from "./health-cache"
import type { ServerProbeResult } from "./health-machine"

// SAFETY: the cache only stores the fetch reference for identity comparison; this fake is never called.
const fakeFetch = (handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
  handler as typeof globalThis.fetch

const fetcher = fakeFetch(async () => new Response())

const healthy: ServerProbeResult = { type: "healthy", version: "1.2.3" }

describe("probeHealthCached", () => {
  test("reuses a fresh probe, drops an expired one, and reclaims its entry", async () => {
    setSystemTime(new Date("2026-12-15T00:00:00Z"))
    const cache = createHealthProbeCache()
    let probes = 0
    const probe = () => {
      probes += 1
      return Promise.resolve(healthy)
    }

    try {
      const first = probeHealthCached(cache, "a", fetcher, probe)
      expect(probeHealthCached(cache, "a", fetcher, probe)).toBe(first)
      await first
      expect(probes).toBe(1)

      // Past the 750 ms reuse window the entry is dropped, not retained, and the endpoint probes again.
      setSystemTime(new Date("2026-12-15T00:00:01Z"))
      const second = probeHealthCached(cache, "a", fetcher, probe)
      expect(second).not.toBe(first)
      await second
      expect(probes).toBe(2)
      expect(cache.size).toBe(1)

      // An endpoint that is never probed again is reclaimed once its entry expires and another probe prunes.
      setSystemTime(new Date("2026-12-15T00:00:02Z"))
      await probeHealthCached(cache, "b", fetcher, probe)
      expect(cache.has("a")).toBe(false)
      expect(cache.has("b")).toBe(true)
    } finally {
      setSystemTime()
    }
  })

  test("stays within its bound across many distinct endpoints without evicting in-flight probes", async () => {
    const cache = createHealthProbeCache()
    const total = maxHealthCacheEntries + 8

    for (let index = 0; index < total; index++) {
      await probeHealthCached(cache, `settled-${index}`, fetcher, () => Promise.resolve(healthy))
    }
    expect(cache.size).toBeLessThanOrEqual(maxHealthCacheEntries)
    expect(cache.has(`settled-${total - 1}`)).toBe(true)
    expect(cache.has("settled-0")).toBe(false)

    // In-flight entries are never evicted to make room: dropping one would duplicate its probe.
    let release: (result: ServerProbeResult) => void = () => {}
    const pending = new Promise<ServerProbeResult>((resolve) => {
      release = resolve
    })
    const inFlight = probeHealthCached(cache, "in-flight", fetcher, () => pending)
    for (let index = 0; index < total; index++) {
      await probeHealthCached(cache, `later-${index}`, fetcher, () => Promise.resolve(healthy))
    }
    expect(cache.has("in-flight")).toBe(true)
    expect(probeHealthCached(cache, "in-flight", fetcher, () => Promise.resolve(healthy))).toBe(inFlight)

    release(healthy)
    await inFlight
  })
})
