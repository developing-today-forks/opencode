import { describe, expect, setSystemTime, test } from "bun:test"
import type { ServerConnection } from "@/runtime/server/registry"
import { checkServerHealth, maxHealthCacheEntries, probeHealthCached, type HealthCacheEntry } from "./health"
import type { ServerProbeResult } from "./health-machine"

const server: ServerConnection.HttpBase = {
  url: "http://localhost:4096",
}

const info = (version = "1.2.3") =>
  Response.json({ version, pid: 1, urls: [server.url], paths: { tmp: "/tmp/opencode" } })

// SAFETY: `checkServerHealth` only calls `fetch(input, init)`, which these fakes implement; none reads `preconnect`.
const fakeFetch = (handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
  handler as typeof globalThis.fetch

// Puts back the `AbortSignal.timeout` a test replaced, or removes the stand-in when the runtime had none.
function restoreTimeout(descriptor: PropertyDescriptor | undefined) {
  if (descriptor) return void Object.defineProperty(AbortSignal, "timeout", descriptor)

  const signal: Partial<typeof AbortSignal> = AbortSignal
  delete signal.timeout
}

function abortFromInput(input: RequestInfo | URL, init?: RequestInit) {
  if (init?.signal) return init.signal

  if (input instanceof Request) return input.signal

  return undefined
}

describe("checkServerHealth", () => {
  test.each([undefined, "secret"])("reads /api/info authenticating with only the password (%s)", async (password) => {
    const requests: { path: string; authorization: string | null }[] = []

    const fetch = fakeFetch(async (input, init) => {
      const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input)
      requests.push({ path: url.pathname, authorization: new Headers(init?.headers).get("authorization") })

      return info("2.0.0")
    })

    expect(await checkServerHealth({ ...server, password }, fetch)).toEqual({ type: "healthy", version: "2.0.0" })
    expect(requests).toEqual([
      { path: "/api/info", authorization: password ? `Basic ${btoa(`opencode:${password}`)}` : null },
    ])
  })

  test("reports rejected credentials without retrying", async () => {
    let calls = 0

    const fetch = fakeFetch(async () => {
      calls++

      return new Response(`{"_tag":"UnauthorizedError","message":"Authentication required"}`, {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    })

    expect(await checkServerHealth(server, fetch)).toEqual({ type: "unauthorized" })
    expect(calls).toBe(1)
  })

  test("allows slow servers thirty seconds by default", async () => {
    const timeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")
    const timeoutCalls: number[] = []
    Object.defineProperty(AbortSignal, "timeout", {
      configurable: true,
      value: (ms: number) => {
        timeoutCalls.push(ms)

        return new AbortController().signal
      },
    })

    const fetch = fakeFetch(async () => info())

    await checkServerHealth(server, fetch).finally(() => restoreTimeout(timeout))

    // Health's own bound is the first timeout requested (30s). The client
    // then composes it with its own 120s deadline (#1385/#1562), which is
    // the second call — health's 30s still fires first.
    expect(timeoutCalls[0]).toBe(30_000)
    expect(timeoutCalls).toContain(120_000)
  })

  test("uses timeout fallback when AbortSignal.timeout is unavailable", async () => {
    const timeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")
    Object.defineProperty(AbortSignal, "timeout", {
      configurable: true,
      value: undefined,
    })

    let aborted = false

    const fetch = fakeFetch(
      (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = abortFromInput(input, init)
          signal?.addEventListener(
            "abort",
            () => {
              aborted = true
              reject(new DOMException("Aborted", "AbortError"))
            },
            { once: true },
          )
        }),
    )

    const result = await checkServerHealth(server, fetch, {
      timeoutMs: 10,
    }).finally(() => restoreTimeout(timeout))

    expect(aborted).toBe(true)
    expect(result).toEqual({ type: "unreachable" })
  })

  test("uses provided abort signal", async () => {
    let signal: AbortSignal | undefined

    const fetch = fakeFetch(async (input, init) => {
      signal = abortFromInput(input, init)

      return info()
    })

    const abort = new AbortController()
    await checkServerHealth(server, fetch, {
      signal: abort.signal,
    })

    // The client composes the provided signal with its 120s deadline
    // (#1562), so the fetch sees a composed signal that follows the
    // caller's signal rather than the caller's object itself.
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal).not.toBe(abort.signal)
    expect(signal?.aborted).toBe(false)
    abort.abort()
    expect(signal?.aborted).toBe(true)
  })

  test("retries transient failures and eventually succeeds", async () => {
    let count = 0

    const fetch = fakeFetch(async () => {
      count += 1

      if (count < 3) throw new TypeError("network")

      return info()
    })

    const result = await checkServerHealth(server, fetch, {
      retryCount: 2,
      retryDelayMs: 1,
    })

    expect(count).toBe(3)
    expect(result).toEqual({ type: "healthy", version: "1.2.3" })
  })

  test("returns unreachable when retries are exhausted", async () => {
    let count = 0

    const fetch = fakeFetch(async () => {
      count += 1
      throw new TypeError("network")
    })

    const result = await checkServerHealth(server, fetch, {
      retryCount: 2,
      retryDelayMs: 1,
    })

    expect(count).toBe(3)
    expect(result).toEqual({ type: "unreachable" })
  })
})

describe("probeHealthCached", () => {
  const healthy: ServerProbeResult = { type: "healthy", version: "1.2.3" }
  const fetcher = fakeFetch(async () => info())

  test("reuses a fresh probe, drops an expired one, and reclaims its entry", async () => {
    setSystemTime(new Date("2026-12-15T00:00:00Z"))
    const cache = new Map<string, HealthCacheEntry>()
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
    const cache = new Map<string, HealthCacheEntry>()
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
