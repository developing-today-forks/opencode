export * as InteractiveToken from "./interactive-token.js"

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * Interactive-client token for user-origin launch routes (#3227).
 *
 * Whether a launch is "user" (unsandboxed) was decided by which HTTP route
 * created it, so an agent calling a user-terminal route over the local API
 * got an unsandboxed shell. When the host operator sets
 * OPENCODE_INTERACTIVE_TOKEN in the server environment and the interactive
 * UI sends it back in the x-opencode-interactive-token header, only that UI
 * gets user origin; a request without the token is treated as agent origin
 * and sandboxed. The token is stripped from child environments
 * (STRIPPED_CHILD_ENV_KEYS), so agent shells and tools never inherit it.
 *
 * Unset (the default) keeps the route-decided behaviour, so existing TUI,
 * desktop, web and mobile clients are unaffected until their launcher sets
 * the token and the client sends the header.
 */
export const INTERACTIVE_TOKEN_ENV = "OPENCODE_INTERACTIVE_TOKEN"
export const INTERACTIVE_TOKEN_HEADER = "x-opencode-interactive-token"

const canonical = (value: string | undefined) => value?.trim() ?? ""
// A token is presented as an HTTP header value: only printable ASCII can be
// presented faithfully (Headers refuses CR/LF outright and cannot carry
// non-ASCII), so anything else is invalid, not merely unusual (#3227).
// A short token is guessable by the very agent the gate excludes: generated
// tokens are 43 chars, and anything under 16 is not a credential (#3227).
// Length alone is not entropy: a long token built from a handful of distinct
// characters ("aaaa…", "abab…") is just as guessable, so require at least
// eight distinct characters too (#3227).
const presentable = (token: string) =>
  token.length >= 16 && new Set(token).size >= 8 && /^[!-~]+$/.test(token)

/**
 * Launcher helper: mint a per-launch token into `env` when none is configured
 * and return the token the interactive client must present. Launchers that
 * cannot yet deliver the token to their UI must not call this: enabling the
 * gate without the header would sandbox real user terminals.
 */
export function ensureInteractiveToken(
  env: Record<string, string | undefined> = process.env,
  generate: () => string = () => randomBytes(32).toString("base64url"),
) {
  const existing = canonical(env[INTERACTIVE_TOKEN_ENV])
  if (existing) {
    if (!presentable(existing))
      throw new Error("configured interactive token is not printable ASCII of at least 16 varied characters")
    return existing
  }
  const token = canonical(generate())
  if (!presentable(token)) throw new Error("interactive token generator returned an empty or unpresentable token")
  env[INTERACTIVE_TOKEN_ENV] = token
  return token
}

export function interactiveOrigin(
  headers: Readonly<Record<string, string | undefined>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): "user" | "agent" {
  const configured = env[INTERACTIVE_TOKEN_ENV]
  if (!configured) return "user"
  const expected = canonical(configured)
  // A whitespace-only configured token can never be presented in a header;
  // fail closed as agent origin rather than silently reopening the route.
  if (!presentable(expected)) return "agent"
  const presentedHeaders = Object.entries(headers).filter(
    ([name]) => name.toLowerCase() === INTERACTIVE_TOKEN_HEADER,
  )
  // Case-variant duplicates are ambiguous — one could be injected alongside
  // the UI's own header — so fail closed instead of trusting the first (#3227).
  if (presentedHeaders.length > 1) return "agent"
  const presented = canonical(presentedHeaders[0]?.[1])
  if (!presented) return "agent"
  // Hash both sides so the comparison is constant-time and length-independent.
  const a = createHash("sha256").update(presented).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b) ? "user" : "agent"
}
