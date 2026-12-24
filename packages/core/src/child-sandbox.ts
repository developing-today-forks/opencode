export * as ChildSandbox from "./child-sandbox.js"

import { Context, Effect } from "effect"
import { Global } from "@opencode/util/global"
import { ProtectedPaths } from "@opencode/util/protected-paths"

export type WrapFn = (
  program: string,
  args: ReadonlyArray<string>,
  policy: ProtectedPaths.Policy,
  options?: { readonly spawnerClosesNonStdioFds?: boolean },
) => { readonly command: string; readonly args: string[] }

export type LaunchOrigin = ProtectedPaths.LaunchOrigin

/**
 * Process-boundary wrapper for child subprocesses (macOS deny-write sandbox + FD_CLOEXEC).
 *
 * Launch-origin policy (decided by WHO started the launch, never by binary name or env var):
 * - **Sandboxed** (`origin: "agent"` or omitted/unknown — fail closed): agent `shell` tool,
 *   agent `pty` tool, automation shells, MCP stdio servers, formatters, plugin commands,
 *   integrations, worktree commands, `mcpx`, and GitHub plugin child processes.
 * - **Unsandboxed** (`origin: "user"`): the user's own interactive PTY terminals and direct
 *   user-run shell actions, entered only through these HTTP routes:
 *   - `POST /api/experimental/session/:sessionID/terminal` (`experimental.persistentPty.create`)
 *   - `POST /api/pty` (`pty.create`)
 *   - `POST /api/session/:sessionID/shell` (`session.shell`, via `SessionShell.start`)
 *   - `POST /api/shell` (`shell.create`)
 *   Keeping these user-origin routes outside the macOS sandbox lets user terminals run nested
 *   sandboxes (e.g. Claude Code), edit OpenCode config, and invoke the `opencode` CLI.
 *   Env stripping (`OPENCODE_DB`, `OPENCODE_DATA_DIR`, etc.), safe non-stdio `FD_CLOEXEC`
 *   hygiene, and all in-process write guards still apply to user-origin launches.
 *
 * Known residual (developing-today-forks/opencode#3227):
 * User terminals are decided by the route that created them, unless the operator sets
 * OPENCODE_INTERACTIVE_TOKEN: then all four routes above grant user origin only to a
 * request presenting the token (session.shell records the decided origin in its admitted
 * payload), and a tokenless call is sandboxed as agent origin. Without the token set, the
 * sandbox blocks writes, not network, so an agent can get an unsandboxed shell by calling
 * a user-terminal route over the local API (Code Mode is already authenticated in-process,
 * and agent children inherit `OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD`). The `pty`
 * tool path is closed: it
 * refuses to write to or kill any terminal whose recorded origin is not "agent" (unknown
 * origin fails closed). Env stripping still
 * removes `OPENCODE_DB` and data-dir variables, but the in-process write guards cover only
 * OpenCode's built-in tools: an unsandboxed shell can write the live database directly.
 * Follow-up: developing-today-forks/opencode#3227.
 *
 * Production default is unconditionally fail-closed with no environment-variable skip flag.
 * Tests running under a proven outer sandbox may explicitly provide `outerSandboxTestAdapter`
 * via Effect service injection.
 */
export class Wrapper extends Context.Reference<WrapFn>("@opencode/ChildSandbox/Wrapper", {
  defaultValue: () => (program, args, policy, options) => ProtectedPaths.wrapChildCommand(program, args, policy, options),
}) {}

export function policyFor(
  global: Pick<Global.Interface, "home" | "data" | "state" | "config" | "cache"> = Global.Path,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProtectedPaths.Policy {
  return ProtectedPaths.buildPolicy({
    home: global.home,
    data: global.data,
    state: global.state,
    config: global.config,
    cache: global.cache,
    env,
  })
}

export function stripEnv(
  env: Readonly<Record<string, string | undefined>>,
  global: Pick<Global.Interface, "home" | "data" | "state" | "config" | "cache"> = Global.Path,
): Record<string, string> {
  return ProtectedPaths.stripChildEnv(env, policyFor(global, env))
}

export const wrap = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  global: Pick<Global.Interface, "home" | "data" | "state" | "config" | "cache"> = Global.Path,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly spawnerClosesNonStdioFds?: boolean },
) {
  const wrapper = yield* Wrapper
  const policy = policyFor(global, env)
  return yield* Effect.try({
    try: () => wrapper(program, args, policy, options),
    catch: (cause) =>
      cause instanceof ProtectedPaths.ChildSandboxError
        ? cause
        : new ProtectedPaths.ChildSandboxError(cause instanceof Error ? cause.message : String(cause), { cause }),
  })
})

/**
 * Origin-aware process-boundary wrap for launch paths shared between user interactive
 * terminals/actions and agent-triggered work.
 * - `origin === "user"`: NOT wrapped in macOS sandbox-exec (user terminals can run nested
 *   sandboxes such as Claude Code, edit opencode config, and invoke the opencode CLI), while
 *   still applying safe non-stdio FD_CLOEXEC hygiene; callers still strip protected env vars.
 * - `origin === "agent"` or `origin === undefined` (unknown): fail closed, wrapped in the
 *   macOS deny-write sandbox via `wrap(...)`.
 */
export const wrapForOrigin = Effect.fnUntraced(function* (
  origin: LaunchOrigin | undefined,
  program: string,
  args: ReadonlyArray<string>,
  global: Pick<Global.Interface, "home" | "data" | "state" | "config" | "cache"> = Global.Path,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly spawnerClosesNonStdioFds?: boolean },
) {
  if (!ProtectedPaths.shouldSandboxOrigin(origin)) {
    ProtectedPaths.markNonStdioCloexec()
    return { command: program, args: [...args] }
  }
  return yield* wrap(program, args, global, env, options)
})

/**
 * Explicit test-only process-boundary adapter for integration tests executing inside
 * an outer macOS sandbox-exec runner (which prohibits applying a different nested SBPL profile).
 * Still runs the real production `wrapChildCommand` (verifying binary availability, SBPL syntax
 * generation, and non-stdio FD_CLOEXEC) and optionally records the produced launch spec.
 */
export function outerSandboxTestAdapter(
  onWrapped?: (spec: { readonly command: string; readonly args: string[]; readonly policy: ProtectedPaths.Policy }) => void,
): WrapFn {
  return (program, args, policy, options) => {
    const wrapped = ProtectedPaths.wrapChildCommand(program, args, policy, options)
    onWrapped?.({ command: wrapped.command, args: wrapped.args, policy })
    return { command: program, args: [...args] }
  }
}
