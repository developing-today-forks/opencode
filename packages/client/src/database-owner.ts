import { readFile, realpath } from "node:fs/promises"
import { hostname } from "node:os"
import { isAbsolute } from "node:path"
import type { DiscoverOptions, Info } from "./service.js"
import { probeResult } from "./service-probe.js"
import { matchesVersion } from "./service-version.js"

// No dependency on Core or an Effect runtime: this is the non-secret discovery
// sidecar of the local database owner. The database row, not this file, fences
// execution; clients only use it to authenticate and attach before spawning.
export async function databaseOwner(
  options: DiscoverOptions & { readonly env?: Readonly<Record<string, string | undefined>> },
  registered?: Info,
) {
  const database = options.env?.OPENCODE_DB ?? process.env.OPENCODE_DB
  if (!database || database === ":memory:" || !isAbsolute(database)) return undefined
  const file = await realpath(database).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!file) return undefined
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
  if (owner.host !== hostname()) throw new Error(label + "; cross-host SQLite ownership is unsupported")
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return undefined
    throw new Error(label + "; cannot prove the owner is dead")
  }
  if (!url) throw new Error(label + "; attach to its embedding application instead of starting another server")
  const destination = new URL(url)
  if (destination.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(destination.hostname))
    throw new Error(label + "; automatic attachment requires a loopback HTTP owner URL")
  const supplied = options.env?.OPENCODE_PASSWORD ?? process.env.OPENCODE_PASSWORD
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
