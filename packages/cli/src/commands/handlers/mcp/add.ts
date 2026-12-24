import { EOL } from "node:os"
import path from "node:path"
import { mkdir, open, stat, unlink, type FileHandle } from "node:fs/promises"
import { Effect, Option } from "effect"
import { applyEdits, modify } from "jsonc-parser"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.mcp.commands.add,
  Effect.fn("cli.mcp.add")(function* (input) {
    const url = Option.getOrUndefined(input.url)
    const headers = Option.getOrUndefined(input.header)
    const environment = Option.getOrUndefined(input.env)
    // The CLI framework strands `--` operands on the root command, so read the local server command
    // straight from argv after `--`. This also lets the command carry its own flags (e.g. `npx -y`).
    const dash = process.argv.indexOf("--")
    const command = dash === -1 ? [...input.command] : process.argv.slice(dash + 1)

    const hasCommand = command.length > 0
    if (url && hasCommand)
      return yield* Effect.fail(new Error("Provide either --url <url> or a command after --, not both"))
    if (!url && !hasCommand) return yield* Effect.fail(new Error("Provide either --url <url> or a command after --"))
    if (url && !URL.canParse(url)) return yield* Effect.fail(new Error(`Invalid URL: ${url}`))
    if (url && environment) return yield* Effect.fail(new Error("--env is only valid for local MCP servers"))
    if (hasCommand && headers) return yield* Effect.fail(new Error("--header is only valid for remote MCP servers"))

    const server = url
      ? { type: "remote" as const, url, ...(headers ? { headers } : {}) }
      : { type: "local" as const, command, ...(environment ? { environment } : {}) }

    const global = yield* Global.Service
    const configPath = yield* Effect.promise(() => resolveConfigPath(input.global ? global.config : process.cwd()))
    yield* writeMcpConfig(configPath, input.name, server)
    process.stdout.write(`MCP server "${input.name}" added to ${configPath}` + EOL)
  }),
)

const configCandidates = (directory: string) => [
  path.join(directory, "opencode.json"),
  path.join(directory, "opencode.jsonc"),
  path.join(directory, ".opencode", "opencode.json"),
  path.join(directory, ".opencode", "opencode.jsonc"),
]

const isFile = (candidate: string) =>
  stat(candidate).then(
    (info) => info.isFile(),
    () => false,
  )

export async function resolveConfigPath(directory: string) {
  const candidates = configCandidates(directory)
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate
  }
  return candidates[0]
}

/** Every candidate that exists: the runtime loads all of them, so writers that must not leave a
 * declaration behind (such as plugin removal) have to inspect each one, not just the first. */
export async function resolveConfigPaths(directory: string) {
  const candidates = configCandidates(directory)
  const present = await Promise.all(candidates.map(isFile))
  return candidates.filter((_, index) => present[index])
}

export const writeMcpConfig = Effect.fnUntraced(function* (configPath: string, name: string, server: unknown) {
  const fs = yield* FSUtil.Service
  // The read-modify-write runs under an exclusive lock file beside the config, so concurrent
  // `mcp add` invocations (separate processes included) serialize instead of each publishing a
  // document computed from the same stale read and silently losing the other's server.
  yield* Effect.acquireUseRelease(
    Effect.promise(() => acquireConfigLock(`${configPath}.lock`)),
    () =>
      Effect.gen(function* () {
        const text = yield* fs.readFileString(configPath).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")),
        )
        const edits = modify(text, ["mcp", "servers", name], server, {
          formattingOptions: { tabSize: 2, insertSpaces: true },
        })
        yield* fs.writeAtomic(configPath, applyEdits(text, edits), { modePolicy: "owner-capped" })
      }),
    (handle) => Effect.promise(() => releaseConfigLock(`${configPath}.lock`, handle)),
  )
})

// A lock older than this belongs to a holder that died without releasing (the wait below is
// shorter, so a live holder's lock is never mistaken for stale while a waiter is watching).
const lockStaleMs = 30_000
const lockWaitMs = 10_000

async function acquireConfigLock(lockPath: string): Promise<FileHandle> {
  const deadline = Date.now() + lockWaitMs
  for (;;) {
    const handle = await open(lockPath, "wx", 0o600).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return undefined
      if (error.code !== "ENOENT") throw error
      // The config directory itself does not exist yet (a first-ever add): create it and retry.
      await mkdir(path.dirname(lockPath), { recursive: true })
      return undefined
    })
    if (handle) return handle
    const info = await stat(lockPath).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > lockStaleMs) {
      // A crashed holder left this behind; take it over instead of waiting on it forever.
      await unlink(lockPath).catch(() => undefined)
      continue
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for the MCP config lock at ${lockPath}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function releaseConfigLock(lockPath: string, handle: FileHandle) {
  await handle.close().catch(() => undefined)
  await unlink(lockPath).catch(() => undefined)
}
