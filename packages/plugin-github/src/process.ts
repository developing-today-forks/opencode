export * as GitHubProcess from "./process.js"

import { execFile } from "node:child_process"
import { Effect } from "effect"

export interface Result {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs a program without a shell. Never fails: a missing program or a timeout is a non-zero exit with stderr. */
export type Run = (
  command: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly cwd?: string
    readonly timeout?: number
    /** Written to stdin, which keeps secrets out of the argument list other processes can read. */
    readonly input?: string
    /** Added to the inherited environment. */
    readonly env?: Readonly<Record<string, string>>
  },
) => Effect.Effect<Result>

const STRIPPED_ENV_KEYS = new Set([
  "OPENCODE_DB",
  "OPENCODE_DATA_DIR",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_STATE_DIR",
  "OPENCODE_CACHE_DIR",
  "OPENCHAMBER_DATA_DIR",
  "OPENCHAMBER_INJECTED_ENV",
  "OPENCHAMBER_MANAGED_PROCESS_REGISTRY",
])

function safeEnv(overrides?: Readonly<Record<string, string>>): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...overrides })) {
    if (value === undefined) continue
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase())) continue
    merged[key] = value
  }
  return merged
}

export const run: Run = (command, args, options = {}) =>
  Effect.callback<Result>((resume, signal) => {
    const child = execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeout ?? 30_000,
        signal,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
        env: safeEnv(options.env),
      },
      (error, stdout, stderr) =>
        resume(
          Effect.succeed({
            exitCode: error ? (typeof error.code === "number" ? error.code : 127) : 0,
            stdout,
            stderr: stderr || (error ? error.message : ""),
          }),
        ),
    )
    // A program that exits without reading stdin closes the pipe; the exit code reports the outcome, not EPIPE.
    child.stdin?.on("error", () => {})
    child.stdin?.end(options.input)
  })
