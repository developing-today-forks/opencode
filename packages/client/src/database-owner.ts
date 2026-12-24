import { readFile, realpath } from "node:fs/promises"
import { hostname } from "node:os"
import { isAbsolute } from "node:path"
import type { DiscoverOptions, Info } from "./service.js"
import { probeResult } from "./service-probe.js"
import { matchesVersion } from "./service-version.js"
import { ProcessIdentity } from "@opencode/util/process-identity"
import { ProtectedPaths } from "@opencode/util/protected-paths"

function resolveEnvValue(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  if (overrides && Object.hasOwn(overrides, key)) return overrides[key]
  return process.env[key]
}

// No dependency on Core or an Effect runtime: this is the non-secret discovery
// sidecar of the local database owner. The database row, not this file, fences
// execution; clients only use it to authenticate and attach before spawning.
export async function databaseOwner(
  options: DiscoverOptions & { readonly env?: Readonly<Record<string, string | undefined>> },
  registered?: Info,
) {
  const database = resolveEnvValue(options.env, "OPENCODE_DB")
  if (!database || database === ":memory:" || !isAbsolute(database)) return undefined
  ProtectedPaths.assertNotAliased(database, "database file")
  const file = await realpath(database).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!file) return undefined
  ProtectedPaths.assertNotAliased(file + ".owner.json", "database owner sidecar")
  const text = await readFile(file + ".owner.json", "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (text === undefined) return undefined
  const owner: unknown = JSON.parse(text)
  if (
    !owner ||
    typeof owner !== "object" ||
    !("host" in owner) ||
    !("pid" in owner) ||
    typeof owner.host !== "string" ||
    typeof owner.pid !== "number" ||
    !Number.isInteger(owner.pid) ||
    owner.pid < 1
  )
    throw new Error(`Invalid database owner discovery for ${database}; refusing a second server`)
  const url = "url" in owner && typeof owner.url === "string" ? owner.url : undefined
  const label = `Database ${database} is owned by PID ${owner.pid} on ${owner.host}${url ? " at " + url : " (embedded server)"}`
  const recovery =
    "; after stopping all runtimes using this file, remove only its 'server' row from _runtime_database_owner and its adjacent .owner.json file, then retry"
  if (owner.host !== hostname()) throw new Error(label + "; cross-host SQLite ownership is unsupported" + recovery)
  const stored =
    "identity" in owner &&
    owner.identity &&
    typeof owner.identity === "object" &&
    "bootId" in owner.identity &&
    typeof owner.identity.bootId === "string" &&
    "startTime" in owner.identity &&
    typeof owner.identity.startTime === "string"
      ? { bootId: owner.identity.bootId, startTime: owner.identity.startTime }
      : undefined
  const inspected = await ProcessIdentity.read(owner.pid)
  if (ProcessIdentity.differs(stored, inspected)) return undefined
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return undefined
    throw new Error(label + "; cannot prove the owner is dead" + recovery)
  }
  if (!ProcessIdentity.complete(stored) || !ProcessIdentity.complete(inspected))
    throw new Error(label + "; boot/process identity is unreadable, refusing unsafe recovery" + recovery)
  if (!url) throw new Error(label + "; attach to its embedding application instead of starting another server")
  const destination = new URL(url)
  if (destination.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(destination.hostname))
    throw new Error(label + "; automatic attachment requires a loopback HTTP owner URL")
  const supplied = resolveEnvValue(options.env, "OPENCODE_PASSWORD")
  const password =
    supplied || (registered?.pid === owner.pid && registered.url === url ? registered.password : undefined)
  if (!password) throw new Error(label + "; set OPENCODE_PASSWORD or use the existing managed credential to attach")
  const found = (await probeResult({ url, pid: owner.pid, password })).service
  if (!found?.compatible || found.state !== "ready")
    throw new Error(label + "; owner is not authenticated and ready; refusing another server")
  if (!matchesVersion(found.version, options))
    throw new Error(label + "; client version differs; update/restart through the owning application")
  return found.endpoint
}
