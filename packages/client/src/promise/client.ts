export * as OpenCode from "./client.js"

import { SharedEvents } from "../shared-events.js"
import { OpenCode } from "./generated/index.js"
import type { ClientOptions as GeneratedClientOptions, RequestOptions } from "./generated/client.js"
import { makeRpc } from "./rpc.js"

export type { RequestOptions } from "./generated/client.js"

/** Header carrying the interactive-client token to user-origin launch routes (#3227). */
export const INTERACTIVE_TOKEN_HEADER = "x-opencode-interactive-token"

export interface ClientOptions extends GeneratedClientOptions {
  /**
   * Per-launch token proving an interactive human client (#3227). When the
   * server is launched with OPENCODE_INTERACTIVE_TOKEN set, user-origin
   * terminal/shell routes grant unsandboxed user origin only to requests
   * presenting this token; agent-reachable calls without it are sandboxed.
   * The token belongs to the interactive UI alone: never hand it to agent
   * tools, child environments, or Code Mode. A blank token is refused here
   * rather than silently presenting nothing.
   */
  readonly interactiveToken?: string
}

export function make(options: ClientOptions) {
  const headers = new Headers(options.headers)
  if (options.interactiveToken !== undefined) {
    const token = options.interactiveToken.trim()
    if (!token) throw new Error("interactiveToken must not be blank")
    if (/[\s\u0000-\u001f\u007f]/.test(token))
      throw new Error("interactiveToken must not contain whitespace or control characters")
    // An explicit header wins: a caller that already presents a token is
    // not silently re-credentialed by the convenience option.
    if (!headers.has(INTERACTIVE_TOKEN_HEADER)) headers.set(INTERACTIVE_TOKEN_HEADER, token)
  }
  const resolved: GeneratedClientOptions = { ...options, headers }
  const raw = OpenCode.make(resolved)
  const connect = (input: Parameters<typeof raw.server.connect>[0], requestOptions?: RequestOptions) => {
    const connectHeaders = new Headers(resolved.headers)
    new Headers(requestOptions?.headers).forEach((value, key) => connectHeaders.set(key, value))
    if (!connectHeaders.has("accept")) connectHeaders.set("accept", "application/json")
    return raw.server.connect(input, { ...requestOptions, headers: connectHeaders })
  }
  const events = SharedEvents.make((signal, onActivity, resume) =>
    raw.event.subscribe({ "last-event-id": resume.lastEventID }, { signal, onActivity, onEventId: resume.onEventId }),
  )
  return {
    ...raw,
    server: { ...raw.server, connect },
    rpc: Object.assign(makeRpc(raw, events), raw.rpc),
    event: events,
  }
}
