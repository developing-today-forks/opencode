import type { AIError, FinishReason } from "@opencode/ai/effect"

// A leaf module: the route ledger reads these names and is imported by what `to-session-error` imports.

/**
 * The names an `AIError` reason had before each failure kind got its own tag: its reason tag (span `error.type`), its
 * kind (logs) and its session error type. Session events, spans and logs keep them, since dashboards and alerts query
 * those values.
 */
export function legacyNames(reason: AIError["reason"]): { tag: string; kind: string; type: string } {
  switch (reason._tag) {
    case "RateLimit":
      return { tag: "RateLimit", kind: "rate-limit", type: "provider.rate-limit" }
    case "QuotaExceeded":
      return { tag: "QuotaExceeded", kind: "quota-exceeded", type: "provider.quota" }
    case "ContextOverflow":
      return { tag: "InvalidRequest", kind: "context-overflow", type: "provider.invalid-request" }
    case "PayloadTooLarge":
      return { tag: "InvalidRequest", kind: "payload-too-large", type: "provider.invalid-request" }
    case "MediaLimit":
      return { tag: "InvalidRequest", kind: "media-limit", type: "provider.invalid-request" }
    case "InvalidReasoning":
      return { tag: "InvalidRequest", kind: "invalid-reasoning", type: "provider.invalid-request" }
    case "InvalidRequest":
      return { tag: "InvalidRequest", kind: "invalid-request", type: "provider.invalid-request" }
    case "Authentication":
      return { tag: "Authentication", kind: "auth", type: "provider.auth" }
    case "ContentFilter":
      return { tag: "ContentPolicy", kind: "content-filter", type: "provider.content-filter" }
    case "Provider":
      if (reason.problem === "internal") return { tag: "ProviderInternal", kind: "provider", type: "provider.internal" }
      if (reason.problem === "unknown") return { tag: "UnknownProvider", kind: "provider", type: "provider.unknown" }
      return { tag: "InvalidProviderOutput", kind: "provider", type: "provider.invalid-output" }
    case "InvalidOutput":
      return { tag: "InvalidProviderOutput", kind: "invalid-output", type: "provider.invalid-output" }
    // Only a job's poll deadline was a timeout of its own; an HTTP timeout was a transport failure.
    case "Timeout":
      if (reason.scope === "poll") return { tag: "Timeout", kind: "timeout", type: "provider.timeout" }
      return { tag: "Transport", kind: "timeout", type: "provider.transport" }
    case "Network":
      return { tag: "Transport", kind: "network", type: "provider.transport" }
    case "Unsupported":
      return { tag: "UnsupportedOperation", kind: "unsupported", type: "provider.unsupported-operation" }
    // Raised while a model is made, before any request, so it reads like any other failure to start.
    case "ProviderConfiguration":
      return { tag: "ProviderConfiguration", kind: "provider-configuration", type: "unknown" }
    // Only calls that need a complete answer (`ai.text`, media) fail this way; sessions use `generate`.
    case "Incomplete":
      return { tag: "Incomplete", kind: "incomplete", type: incompleteType[reason.finish.reason] }
    // Only media job results fail this way, and sessions don't read them.
    case "JobIncomplete":
      return { tag: "JobIncomplete", kind: "job-incomplete", type: "provider.invalid-request" }
    default: {
      const exhaustive: never = reason
      return exhaustive
    }
  }
}

const incompleteType = {
  length: "output-limit",
  "content-filter": "provider.content-filter",
  "tool-calls": "provider.invalid-output",
  error: "provider.unknown",
  unknown: "provider.invalid-output",
  stop: "provider.invalid-output",
} satisfies Record<FinishReason, string>
