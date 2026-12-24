export * as InteractiveToken from "./interactive-token.js"

import { timingSafeEqual } from "node:crypto"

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

export function interactiveOrigin(
  headers: Readonly<Record<string, string | undefined>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): "user" | "agent" {
  const expected = env[INTERACTIVE_TOKEN_ENV]
  if (!expected) return "user"
  const presented = headers[INTERACTIVE_TOKEN_HEADER]
  if (!presented) return "agent"
  const a = Buffer.from(presented)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b) ? "user" : "agent"
}
