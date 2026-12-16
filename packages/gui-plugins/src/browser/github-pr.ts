import { Option, Schema } from "effect"
import { createStore } from "solid-js/store"

export type PullRequestStatus = "open" | "draft" | "merged" | "closed"

export type PullRequestInfo = {
  readonly status: PullRequestStatus
  readonly title?: string
}

export type PullRequestRef = {
  readonly owner: string
  readonly repo: string
  readonly number: number
  readonly key: string
}

type CacheEntry = {
  readonly fetchedAt: number
  readonly info?: PullRequestInfo
}

const TTL_MS = 5 * 60 * 1000

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/

const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/

const NUMBER_PATTERN = /^[1-9]\d{0,9}$/

const RESERVED_OWNERS = [
  "about",
  "codespaces",
  "collections",
  "customer-stories",
  "discussions",
  "enterprise",
  "events",
  "explore",
  "features",
  "issues",
  "login",
  "marketplace",
  "new",
  "notifications",
  "orgs",
  "organizations",
  "pricing",
  "pulls",
  "readme",
  "search",
  "security",
  "settings",
  "signup",
  "site",
  "sponsors",
  "team",
  "topics",
  "trending",
  "users",
]

const PullRequestPayload = Schema.Struct({
  title: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  merged: Schema.optional(Schema.Boolean),
  draft: Schema.optional(Schema.Boolean),
})

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(PullRequestPayload))

/** Strictly parses a GitHub PR URL into owner, repo, and number; never forwards query strings or credentials. */
export function parseGitHubPR(url: string): PullRequestRef | undefined {
  if (!URL.canParse(url)) return undefined
  const parsed = new URL(url)

  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return undefined
  }

  const host = parsed.hostname.toLowerCase()

  if (host !== "github.com" && host !== "www.github.com") return undefined

  const segments = parsed.pathname.split("/").filter(Boolean)

  if (segments.length < 4 || segments[2] !== "pull") return undefined

  const owner = segments[0]
  const repo = segments[1]
  const rawNumber = segments[3]

  if (
    !OWNER_PATTERN.test(owner) ||
    RESERVED_OWNERS.includes(owner.toLowerCase()) ||
    !REPO_PATTERN.test(repo) ||
    repo === "." ||
    repo === ".." ||
    !NUMBER_PATTERN.test(rawNumber)
  ) {
    return undefined
  }

  const number = Number(rawNumber)

  return {
    owner,
    repo,
    number,
    key: `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`,
  }
}

/** Decodes GitHub's `/repos/{owner}/{repo}/pulls/{number}` JSON response body into status and title. */
export function decodeGitHubPR(body: string): PullRequestInfo | undefined {
  const payload = Option.getOrUndefined(decodePayload(body))

  if (!payload) return undefined

  const status: PullRequestStatus | undefined = payload.merged
    ? "merged"
    : payload.state === "closed"
      ? "closed"
      : payload.draft
        ? "draft"
        : payload.state === "open"
          ? "open"
          : undefined

  if (!status) return undefined
  const title = payload.title?.trim()

  return title ? { status, title } : { status }
}

export type GitHubPRFetcher = (ref: PullRequestRef) => Promise<PullRequestInfo | undefined>

/** Deadline for one PR metadata lookup: a stalled response must settle so the cache entry can be retried. */
export const GITHUB_PR_FETCH_TIMEOUT_MS = 10_000

/** Largest PR metadata body worth buffering: only `title`, `state`, `merged`, and `draft` are decoded from it. */
export const GITHUB_PR_RESPONSE_MAX_BYTES = 1024 * 1024

const readBoundedBody = async (response: Response, signal: AbortSignal): Promise<string | undefined> => {
  if (!response.body) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ""
  let released = false
  const release = () => {
    if (released) return
    released = true
    reader.releaseLock()
  }
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
    release()
  }
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > GITHUB_PR_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined)
        return undefined
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    return undefined
  } finally {
    signal.removeEventListener("abort", cancel)
    release()
  }
  return text + decoder.decode()
}

/**
 * The default lookup: one fetch bounded by a deadline and a streaming body
 * cap, settling as `undefined` on timeout, transport failure, or an
 * oversized body so the cache clears its in-flight entry and can retry.
 */
export const fetchGitHubPR = async (
  ref: PullRequestRef,
  timeoutMs: number = GITHUB_PR_FETCH_TIMEOUT_MS,
): Promise<PullRequestInfo | undefined> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const aborted = new Promise<undefined>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(undefined), { once: true })
  })
  try {
    const response = await Promise.race([
      fetch(`https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, {
        headers: { Accept: "application/vnd.github+json" },
        credentials: "omit",
        signal: controller.signal,
      }).catch(() => undefined),
      aborted,
    ])
    if (!response?.ok) return undefined
    const body = await Promise.race([readBoundedBody(response, controller.signal), aborted])
    return body ? decodeGitHubPR(body) : undefined
  } finally {
    clearTimeout(timer)
  }
}

const defaultFetcher: GitHubPRFetcher = (ref) => fetchGitHubPR(ref)

/** Reactive, TTL-cached GitHub PR metadata lookup with in-flight deduplication and negative caching for private repos. */
export function createGitHubPRCache(fetcher: GitHubPRFetcher = defaultFetcher, now: () => number = () => Date.now()) {
  const [entries, setEntries] = createStore<Record<string, CacheEntry | undefined>>({})
  const inFlight = new Map<string, Promise<void>>()

  const read = (url: string): PullRequestInfo | undefined => {
    const ref = parseGitHubPR(url)

    return ref ? entries[ref.key]?.info : undefined
  }

  const load = (url: string) => {
    const ref = parseGitHubPR(url)

    if (!ref) return
    const existing = entries[ref.key]

    if (existing && now() - existing.fetchedAt < TTL_MS) return

    if (inFlight.has(ref.key)) return

    const task = fetcher(ref)
      .catch(() => undefined)
      .then((info) => {
        inFlight.delete(ref.key)
        setEntries(ref.key, { fetchedAt: now(), info })
      })

    inFlight.set(ref.key, task)
  }

  return { read, load }
}
