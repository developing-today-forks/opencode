import { describe, expect, test } from "bun:test"
import {
  createGitHubPRCache,
  decodeGitHubPR,
  fetchGitHubPR,
  GITHUB_PR_RESPONSE_MAX_BYTES,
  parseGitHubPR,
  type PullRequestRef,
} from "./github-pr"

describe("parseGitHubPR", () => {
  test("parses valid GitHub PR URLs including subpaths", () => {
    expect(parseGitHubPR("https://github.com/anomalyco/opencode/pull/66835")).toEqual({
      owner: "anomalyco",
      repo: "opencode",
      number: 66835,
      key: "anomalyco/opencode#66835",
    })
    expect(parseGitHubPR("https://www.github.com/AnomalyCo/OpenCode/pull/42/files?w=1#diff")).toEqual({
      owner: "AnomalyCo",
      repo: "OpenCode",
      number: 42,
      key: "anomalyco/opencode#42",
    })
  })

  test("rejects non-PR, reserved, and credentialed URLs", () => {
    expect(parseGitHubPR("https://github.com/anomalyco/opencode/issues/42")).toBeUndefined()
    expect(parseGitHubPR("https://github.com/settings/tokens/pull/1")).toBeUndefined()
    expect(parseGitHubPR("https://user:pass@github.com/anomalyco/opencode/pull/1")).toBeUndefined()
    expect(parseGitHubPR("https://gitlab.com/org/repo/pull/1")).toBeUndefined()
  })
})

describe("decodeGitHubPR", () => {
  test("decodes open, draft, merged, and closed PR states", () => {
    expect(decodeGitHubPR(JSON.stringify({ state: "open", draft: false, merged: false, title: "Fix bug" }))).toEqual({
      status: "open",
      title: "Fix bug",
    })
    expect(decodeGitHubPR(JSON.stringify({ state: "open", draft: true, merged: false, title: "WIP" }))).toEqual({
      status: "draft",
      title: "WIP",
    })
    expect(decodeGitHubPR(JSON.stringify({ state: "closed", merged: true, title: "Shipped" }))).toEqual({
      status: "merged",
      title: "Shipped",
    })
    expect(decodeGitHubPR(JSON.stringify({ state: "closed", merged: false, title: "Dropped" }))).toEqual({
      status: "closed",
      title: "Dropped",
    })
    expect(decodeGitHubPR(JSON.stringify({ message: "Not Found" }))).toBeUndefined()
  })
})

describe("fetchGitHubPR", () => {
  const ref: PullRequestRef = { owner: "anomalyco", repo: "opencode", number: 42, key: "anomalyco/opencode#42" }
  const realFetch = globalThis.fetch

  const stubFetch = (impl: typeof fetch, run: () => Promise<void>) => async () => {
    globalThis.fetch = impl
    try {
      await run()
    } finally {
      globalThis.fetch = realFetch
    }
  }

  test("decodes a normal response and passes an abort signal to fetch", async () => {
    let seenSignal: AbortSignal | null | undefined
    await stubFetch(
      async (_input, init) => {
        seenSignal = init?.signal
        return new Response(JSON.stringify({ state: "open", draft: false, merged: false, title: "Fix bug" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
      async () => {
        await expect(fetchGitHubPR(ref)).resolves.toEqual({ status: "open", title: "Fix bug" })
        expect(seenSignal).toBeInstanceOf(AbortSignal)
      },
    )
  })

  test("settles as undefined when the body never settles, within the deadline", async () => {
    let body: ReadableStream<Uint8Array> | null = null
    let cancelled = false
    await stubFetch(
      async () => {
        const response = new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // A stalled body: no chunk ever arrives and the stream never closes.
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 200 },
        ),
        body = response.body
        return response
      },
      async () => {
        const started = Date.now()
        await expect(fetchGitHubPR(ref, 25)).resolves.toBeUndefined()
        expect(Date.now() - started).toBeLessThan(5_000)
        expect(cancelled).toBe(true)
        expect(body?.locked).toBe(false)
      },
    )
  })

  test("rejects a streamed over-cap body without reading it fully", async () => {
    let pulls = 0
    let cancelled = false
    await stubFetch(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulls += 1
              controller.enqueue(new Uint8Array(64 * 1024))
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 200 },
        ),
      async () => {
        await expect(fetchGitHubPR(ref)).resolves.toBeUndefined()
        expect(cancelled).toBe(true)
        // The cap is crossed after 17 chunks of 64 KiB; a full buffer-then-check
        // read would keep pulling far beyond that.
        expect(pulls).toBeLessThanOrEqual(GITHUB_PR_RESPONSE_MAX_BYTES / (64 * 1024) + 2)
      },
    )
  })
})

describe("createGitHubPRCache", () => {
  test("deduplicates in-flight requests, caches results within TTL, and refreshes after TTL", async () => {
    let time = 1_000
    const calls: PullRequestRef[] = []

    const cache = createGitHubPRCache(
      async (ref) => {
        calls.push(ref)

        return { status: "merged", title: `PR ${ref.number}` }
      },
      () => time,
    )

    const url = "https://github.com/anomalyco/opencode/pull/66364"
    cache.load(url)
    cache.load(url)
    await Promise.resolve()
    await Promise.resolve()

    expect(calls).toHaveLength(1)
    expect(cache.read(url)).toEqual({ status: "merged", title: "PR 66364" })

    // Still fresh within 5m TTL
    time += 60_000
    cache.load(url)
    expect(calls).toHaveLength(1)

    // Refreshes once TTL expires
    time += 5 * 60 * 1000
    cache.load(url)
    await Promise.resolve()
    expect(calls).toHaveLength(2)
  })

  test("negative-caches 404/private repos within TTL", async () => {
    let time = 1_000
    let count = 0

    const cache = createGitHubPRCache(
      async () => {
        count += 1

        return undefined
      },
      () => time,
    )

    const url = "https://github.com/private-org/secret/pull/9"
    cache.load(url)
    await Promise.resolve()
    await Promise.resolve()

    expect(count).toBe(1)
    expect(cache.read(url)).toBeUndefined()

    time += 60_000
    cache.load(url)
    expect(count).toBe(1)
  })
})
