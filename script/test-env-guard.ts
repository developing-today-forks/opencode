import fs from "node:fs"
import os from "node:os"
import path from "node:path"

function realAccountHome(): string {
  // Bun's os.userInfo().homedir caches startup $HOME rather than querying getpwuid().
  // Read the real OS account home directly so tests launched with overridden $HOME
  // still reject inherited paths pointing at the operator's live account directories.
  if (process.platform === "darwin" && "Bun" in globalThis) {
    try {
      const { dlopen, FFIType, CString, read } = require("bun:ffi") as typeof import("bun:ffi")
      const lib = dlopen("libSystem.B.dylib", {
        getuid: { args: [], returns: FFIType.u32 },
        getpwuid: { args: [FFIType.u32], returns: FFIType.ptr },
      })
      const pw = lib.symbols.getpwuid(lib.symbols.getuid())
      if (pw) {
        const dirPtr = read.ptr(pw, 48)
        if (dirPtr) {
          const dir = new CString(dirPtr).toString()
          if (dir && path.isAbsolute(dir)) return dir
        }
      }
    } catch {
      // Fall through.
    }
  }
  if (process.platform === "linux" && typeof process.getuid === "function") {
    try {
      const uid = String(process.getuid())
      for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
        const parts = line.split(":")
        if (parts[2] === uid && parts[5] && path.isAbsolute(parts[5])) return parts[5]
      }
    } catch {
      // Fall through.
    }
  }
  try {
    const info = os.userInfo()
    if (info.homedir) return info.homedir
  } catch {
    // Minimal containers without /etc/passwd fall back to os.homedir().
  }
  return os.homedir()
}

const MAX_SYMLINK_HOPS = 40

function canonical(file: string): string {
  let current = path.resolve(file)
  let hops = 0
  while (true) {
    const parsed = path.parse(current)
    const remainder = current.slice(parsed.root.length)
    const segments = remainder.split(path.sep).filter((segment) => segment.length > 0 && segment !== ".")
    let prefix = parsed.root
    let expanded = false
    for (let index = 0; index < segments.length; index++) {
      const next = path.join(prefix, segments[index]!)
      let info
      try {
        info = fs.lstatSync(next)
      } catch {
        return path.join(prefix, ...segments.slice(index))
      }
      if (info.isSymbolicLink()) {
        hops += 1
        if (hops > MAX_SYMLINK_HOPS) return current
        const link = fs.readlinkSync(next)
        const target = path.isAbsolute(link) ? link : path.resolve(prefix, link)
        current = path.resolve(path.join(target, ...segments.slice(index + 1)))
        expanded = true
        break
      }
      prefix = next
    }
    if (!expanded) return prefix
  }
}

function bothForms(file: string): string[] {
  const resolved = path.resolve(file)
  const canon = canonical(resolved)
  return resolved === canon ? [resolved] : [resolved, canon]
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
}

function liveRootsForAccount(accountHome: string): string[] {
  const roots = [
    path.join(accountHome, ".local", "share", "opencode"),
    path.join(accountHome, ".local", "state", "opencode"),
    path.join(accountHome, ".config", "opencode"),
    path.join(accountHome, ".cache", "opencode"),
    path.join(accountHome, ".local", "share", "openchamber"),
    path.join(accountHome, ".local", "state", "openchamber"),
    path.join(accountHome, ".config", "openchamber"),
    path.join(accountHome, ".config", "openchamber-dev"),
    path.join(accountHome, ".config", "OpenChamber"),
    path.join(accountHome, ".openchamber"),
    ...["OpenCode", "opencode", "OpenChamber", "OpenChamber Dev", "openchamber", "ai.opencode.desktop", "ai.opencode.desktop.dev"].map(
      (name) => path.join(accountHome, "Library", "Application Support", name),
    ),
  ]
  return [...new Set(roots.flatMap(bothForms))]
}

export interface Violation {
  readonly variable: string
  readonly raw: string
  readonly resolved: string
  readonly matchedRoot: string
}

/**
 * Check inherited environment variables for any path pointing into real live OpenCode/OpenChamber
 * data, state, config, or account-home roots (INCLUDING worktree/, lead/, tmp/, private/, chats/).
 * Test policy is intentionally stricter than runtime child sandbox policy: tests must NEVER target
 * any path inside the real user account home or real live roots.
 */
export function findDangerousInheritedEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  accountHome: string = realAccountHome(),
): Violation | undefined {
  const liveRoots = liveRootsForAccount(accountHome)
  const accountForms = bothForms(accountHome)

  const checkPath = (variable: string, raw: string, candidate: string, forbidWholeAccountHome: boolean): Violation | undefined => {
    for (const form of bothForms(candidate)) {
      for (const root of liveRoots) {
        if (isInside(root, form)) return { variable, raw, resolved: form, matchedRoot: root }
      }
      if (forbidWholeAccountHome) {
        for (const homeForm of accountForms) {
          if (isInside(homeForm, form)) return { variable, raw, resolved: form, matchedRoot: homeForm }
        }
      }
    }
    return undefined
  }

  const db = env.OPENCODE_DB?.trim()
  if (db && db !== ":memory:") {
    const baseData = env.XDG_DATA_HOME?.trim()
      ? path.join(env.XDG_DATA_HOME.trim(), "opencode")
      : path.join(env.HOME?.trim() || accountHome, ".local", "share", "opencode")
    const candidate = path.isAbsolute(db) ? db : path.resolve(baseData, db)
    const hit = checkPath("OPENCODE_DB", db, candidate, true)
    if (hit) return hit
  }

  const directPathVars = [
    "OPENCODE_TEST_HOME",
    "OPENCODE_DATA_DIR",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG",
    "OPENCODE_STATE_DIR",
    "OPENCODE_CACHE_DIR",
    "OPENCHAMBER_DATA_DIR",
    "OPENCHAMBER_CHATS_DIR",
    "OPENCHAMBER_MANAGED_PROCESS_REGISTRY",
  ] as const

  for (const name of directPathVars) {
    const value = env[name]?.trim()
    if (!value) continue
    const hit = checkPath(name, value, value, true)
    if (hit) return hit
  }

  const xdgHomeVars = [
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
  ] as const

  for (const name of xdgHomeVars) {
    const value = env[name]?.trim()
    if (!value) continue
    for (const candidate of [value, path.join(value, "opencode"), path.join(value, "openchamber")]) {
      const hit = checkPath(name, value, candidate, true)
      if (hit) return hit
    }
  }

  for (const name of ["XDG_CONFIG_DIRS", "XDG_DATA_DIRS"] as const) {
    const value = env[name]?.trim()
    if (!value) continue
    for (const entry of value.split(path.delimiter).filter(Boolean)) {
      for (const candidate of [entry, path.join(entry, "opencode"), path.join(entry, "openchamber")]) {
        const hit = checkPath(name, value, candidate, false)
        if (hit) return hit
      }
    }
  }

  return undefined
}

export function assertSafeInheritedTestEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const violation = findDangerousInheritedEnv(env)
  if (!violation) return
  process.stderr.write(
    `[test-env-guard] ABORTING before imports: inherited ${violation.variable}=${JSON.stringify(violation.raw)} ` +
      `resolves to ${violation.resolved} inside protected live root ${violation.matchedRoot}.\n` +
      `Re-run with env -u OPENCODE_DB -u OPENCODE_DATA_DIR and isolated temporary HOME/XDG directories.\n`,
  )
  process.exit(1)
}

export function safeTemporaryRoot(): string {
  const accountHome = realAccountHome()
  const rawTmp = os.tmpdir()
  if (process.platform !== "win32" && accountHome) {
    for (const homeForm of bothForms(accountHome)) {
      if (bothForms(rawTmp).some((tmpForm) => isInside(homeForm, tmpForm))) return "/tmp"
    }
  }
  return rawTmp
}

export function buildIsolatedXdgEnv(home: string): Record<string, string> {
  const config = path.join(home, ".config")
  const data = path.join(home, ".local", "share")
  const cache = path.join(home, ".cache")
  const state = path.join(home, ".local", "state")
  const runtime = path.join(home, "runtime")
  const configDirs = path.join(home, "config-dirs")
  const dataDirs = path.join(home, "data-dirs")
  const temporary = path.join(home, "tmp")

  for (const dir of [config, data, cache, state, runtime, configDirs, dataDirs, temporary]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  return {
    HOME: home,
    OPENCODE_TEST_HOME: home,
    OPENCODE_MCPX_DAEMON: "0",
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime,
    XDG_CONFIG_DIRS: configDirs,
    XDG_DATA_DIRS: dataDirs,
    OPENCODE_CONFIG_DIR: path.join(config, "opencode"),
    TMPDIR: temporary,
    ...(process.platform === "win32" ? { USERPROFILE: home, TMP: temporary, TEMP: temporary } : {}),
  }
}

export const CLEARED_TEST_ENV_KEYS = [
  "OPENCODE_DATA_DIR",
  "OPENCODE_STATE_DIR",
  "OPENCODE_CACHE_DIR",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCHAMBER_DATA_DIR",
  "OPENCHAMBER_CHATS_DIR",
  "OPENCHAMBER_INJECTED_ENV",
  "OPENCHAMBER_MANAGED_PROCESS_REGISTRY",
] as const

export function guardAndIsolateTestEnv(options: { readonly defaultDb?: ":memory:" | "file" } = {}): void {
  assertSafeInheritedTestEnv(process.env)

  const existingHome = process.env.OPENCODE_TEST_HOME
  if (existingHome) {
    // Ensure HOME and all XDG roots (including RUNTIME_DIR, CONFIG_DIRS, DATA_DIRS) and cleared keys
    // are isolated even when a runner already created OPENCODE_TEST_HOME.
    const isolated = buildIsolatedXdgEnv(existingHome)
    process.env.HOME = existingHome
    for (const [key, value] of Object.entries(isolated)) {
      if (!process.env[key]) process.env[key] = value
    }
    for (const key of CLEARED_TEST_ENV_KEYS) delete process.env[key]
    if (!process.env.OPENCODE_DB) {
      process.env.OPENCODE_DB = options.defaultDb === "file" ? path.join(existingHome, "opencode.db") : ":memory:"
    }
    return
  }

  const home = fs.realpathSync(fs.mkdtempSync(path.join(safeTemporaryRoot(), "oc-")))
  const isolated = buildIsolatedXdgEnv(home)
  for (const [key, value] of Object.entries(isolated)) process.env[key] = value
  for (const key of CLEARED_TEST_ENV_KEYS) delete process.env[key]
  process.env.OPENCODE_DB = options.defaultDb === "file" ? path.join(home, "opencode.db") : ":memory:"

  if (process.env.DB_PREVENTION_KEEP_PROOF_FIXTURES !== "1") {
    process.once("exit", () => {
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
      } catch {}
    })
  }
}
