export * as ProtectedPaths from "./protected-paths.js"

import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"

export const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec"

export const SERVER_OWNED_DATA_DIRS = [
  "backup",
  "backups",
  "blobs",
  "storage",
  "snapshot",
  "shell",
  "tool-output",
  "artifacts",
  "log",
  "repos",
  "files",
] as const

export const SERVER_OWNED_DATA_FILES = [
  "auth.json",
  "account.json",
  "antigravity-accounts.json",
  "route-overrides.json",
  "route-feedback.jsonl",
  "plans.json",
  "plan-notes.jsonl",
] as const

export const EXPLICIT_ALLOWED_DATA_SUBDIRS = ["worktree", "tmp", "lead", "private"] as const

export const STRIPPED_CHILD_ENV_KEYS = [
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
] as const

const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"] as const

const DB_FILENAME_REGEX = /^(?:opencode[^/]*\.db[^/]*|[^/]+\.(?:db|sqlite|sqlite3)[^/]*)$/i
const CLOUD_BACKUP_DIR_NAME = "opencode-backup"

export class ProtectedPathError extends Error {
  readonly target: string
  readonly reason: string
  constructor(target: string, reason: string) {
    super(`Refusing to modify protected path ${target}: ${reason}`)
    this.name = "ProtectedPathError"
    this.target = target
    this.reason = reason
  }
}

export class ChildSandboxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ChildSandboxError"
  }
}

export interface PolicyInput {
  readonly home?: string
  readonly data?: string
  readonly state?: string
  readonly config?: string
  readonly cache?: string
  readonly database?: string
  readonly databases?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface Policy {
  readonly dataRoots: ReadonlyArray<string>
  readonly deniedDirs: ReadonlyArray<string>
  readonly deniedFiles: ReadonlyArray<string>
  readonly alwaysDeniedFiles: ReadonlyArray<string>
  readonly allowedDirs: ReadonlyArray<string>
  readonly protectedAncestors: ReadonlyArray<string>
  readonly cloudStorageRoots: ReadonlyArray<string>
}

interface BunFfiSymbol {
  readonly args: ReadonlyArray<string>
  readonly returns: string
}

interface BunFfiModule {
  readonly FFIType: {
    readonly i32: string
    readonly u32: string
    readonly u64: string
    readonly ptr: string
  }
  readonly CString: new (pointer: number) => { toString(): string }
  readonly read: {
    readonly ptr: (pointer: number, byteOffset?: number) => number
  }
  readonly dlopen: <S extends Record<string, BunFfiSymbol>>(
    path: string,
    symbols: S,
  ) => { readonly symbols: Record<keyof S, (...args: ReadonlyArray<number | bigint>) => number> }
}

const BUN_FFI_SPECIFIER = "bun:ffi"

function loadBunFfi(): BunFfiModule | undefined {
  if (!("Bun" in globalThis)) return undefined
  try {
    return createRequire(import.meta.url)(BUN_FFI_SPECIFIER) as BunFfiModule
  } catch {
    return undefined
  }
}

let cachedRealHome: string | undefined

export function realAccountHome(): string {
  if (cachedRealHome !== undefined) return cachedRealHome
  // In Bun on macOS, os.userInfo().homedir caches $HOME from process startup rather than
  // querying OpenDirectory/passwd. Read the true OS account home directly so tests and
  // sandbox policies running with overridden $HOME always protect the real user account.
  if (process.platform === "darwin") {
    const ffi = loadBunFfi()
    if (ffi) {
      try {
        const lib = ffi.dlopen("libSystem.B.dylib", {
          getuid: { args: [], returns: ffi.FFIType.u32 },
          getpwuid: { args: [ffi.FFIType.u32], returns: ffi.FFIType.ptr },
        })
        const pw = lib.symbols.getpwuid(lib.symbols.getuid())
        if (pw) {
          // macOS 64-bit struct passwd: pw_dir is at byte offset 48.
          const dirPtr = ffi.read.ptr(pw, 48)
          if (dirPtr) {
            const dir = new ffi.CString(dirPtr).toString()
            if (dir && path.isAbsolute(dir)) {
              cachedRealHome = dir
              return dir
            }
          }
        }
      } catch {
        // Fall through to os.userInfo().
      }
    }
  }
  if (process.platform === "linux" && typeof process.getuid === "function") {
    try {
      const uid = String(process.getuid())
      for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
        const parts = line.split(":")
        if (parts[2] === uid && parts[5] && path.isAbsolute(parts[5])) {
          cachedRealHome = parts[5]
          return parts[5]
        }
      }
    } catch {
      // Fall through to os.userInfo().
    }
  }
  try {
    const info = os.userInfo()
    if (info.homedir) {
      cachedRealHome = info.homedir
      return info.homedir
    }
  } catch {
    // Minimal containers without /etc/passwd fall back to os.homedir().
  }
  cachedRealHome = os.homedir()
  return cachedRealHome
}

const MAX_SYMLINK_HOPS = 40

/** Probe-error policy for this guard: an ENOENT/ENOTDIR probe result means the
 * component genuinely does not exist (yet) and may be treated lexically. Any
 * other probe error (EACCES, ELOOP, ENAMETOOLONG, ...) leaves the path's true
 * identity unknown, so the probe fails closed — it throws ProtectedPathError
 * or treats the path as protected — instead of silently treating the path as
 * unprotected. The catches below implement exactly that split. */
function probeErrorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined
}

function isMissingComponent(error: unknown): boolean {
  const code = probeErrorCode(error)
  return code === "ENOENT" || code === "ENOTDIR"
}

function nativeRealpath(existing: string): string {
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(existing) : realpathSync(existing)
  } catch (error) {
    // The prefix was lstat-verified to exist; a missing-component race keeps
    // the lexical prefix, anything else leaves the resolution unproven.
    if (isMissingComponent(error)) return existing
    throw new ProtectedPathError(
      existing,
      `cannot resolve the real path of ${existing} (${probeErrorCode(error) ?? "unknown error"})`,
    )
  }
}

/**
 * Resolve a path canonically even when the target or intermediate directories do not exist yet,
 * including dangling symlinks at any ancestor or leaf component.
 * Recovers on-disk casing for the longest existing prefix via `realpathSync.native`.
 * Fails closed (throws ProtectedPathError) on symlink loops (> MAX_SYMLINK_HOPS).
 */
export function canonical(file: string): string {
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
        info = lstatSync(next)
      } catch (error) {
        // Component does not exist yet: recover native on-disk casing for the existing prefix
        // and append the remaining lexical segments. Only ENOENT/ENOTDIR prove
        // non-existence; any other probe error leaves a possible symlink at or
        // below this component unexpanded, so it fails closed.
        if (isMissingComponent(error))
          return path.join(nativeRealpath(prefix), ...segments.slice(index))
        throw new ProtectedPathError(
          file,
          `cannot inspect path component ${next} (${probeErrorCode(error) ?? "unknown error"})`,
        )
      }
      if (info.isSymbolicLink()) {
        hops += 1
        if (hops > MAX_SYMLINK_HOPS) {
          throw new ProtectedPathError(file, `symlink depth exceeded ${MAX_SYMLINK_HOPS} hops`)
        }
        const link = readlinkSync(next)
        const target = path.isAbsolute(link) ? link : path.resolve(prefix, link)
        current = path.resolve(path.join(target, ...segments.slice(index + 1)))
        expanded = true
        break
      }
      prefix = next
    }
    if (!expanded) return nativeRealpath(prefix)
  }
}

function bothForms(file: string): string[] {
  const resolved = path.resolve(file)
  const canon = canonical(resolved)
  return resolved === canon ? [resolved] : [resolved, canon]
}

function unique(items: Iterable<string>): string[] {
  return [...new Set(items)].filter((item) => item.length > 0)
}

const CASE_INSENSITIVE_PLATFORM = process.platform === "darwin" || process.platform === "win32"

function normPath(value: string): string {
  return CASE_INSENSITIVE_PLATFORM ? value.toLowerCase() : value
}

export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(normPath(parent), normPath(child))
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
}

export function isStrictAncestor(ancestor: string, descendant: string): boolean {
  const rel = path.relative(normPath(ancestor), normPath(descendant))
  return rel !== "" && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)
}

function isDbFileName(name: string): boolean {
  return DB_FILENAME_REGEX.test(name)
}

function isCloudStorageBackupPath(candidate: string, cloudStorageRoots: ReadonlyArray<string>): boolean {
  const normCandidate = normPath(candidate)
  for (const root of cloudStorageRoots) {
    const rel = path.relative(normPath(root), normCandidate)
    if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) continue
    const segments = rel.split(path.sep)
    if (segments.length >= 2 && segments[1]?.toLowerCase() === CLOUD_BACKUP_DIR_NAME) return true
  }
  return false
}

function isCloudStorageBackupAncestor(candidate: string, cloudStorageRoots: ReadonlyArray<string>): boolean {
  const normCandidate = normPath(candidate)
  for (const root of cloudStorageRoots) {
    if (normCandidate === normPath(root) || isStrictAncestor(candidate, root)) return true
    const rel = path.relative(normPath(root), normCandidate)
    if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) continue
    // A single provider folder directly under Library/CloudStorage contains <provider>/opencode-backup.
    if (rel.split(path.sep).length === 1) return true
  }
  return false
}

function dbSiblings(dbFile: string): string[] {
  return [dbFile, `${dbFile}-wal`, `${dbFile}-shm`, `${dbFile}-journal`, `${dbFile}.owner.json`]
}

function isNixPath(candidate: string): boolean {
  const normalized = candidate.replaceAll("\\", "/")
  return (
    normalized === "/nix" ||
    normalized.startsWith("/nix/") ||
    normalized.endsWith("/.config/nix") ||
    normalized.includes("/.config/nix/")
  )
}

function ancestorStopRoots(accountHome: string, env: Readonly<Record<string, string | undefined>>): Set<string> {
  const stops = new Set<string>(["/", "/tmp", "/private", "/private/tmp", "/var", "/private/var", "/Users", "/home", "/nix"])
  const add = (dir: string | undefined) => {
    if (!dir) return
    for (const form of bothForms(dir)) stops.add(form)
  }
  add(os.tmpdir())
  add(env.TMPDIR)
  add(env.DB_PREVENTION_EVIDENCE_ROOT)
  // Protect accountHome itself as an ancestor, stop at its parent (/Users or /home).
  add(path.dirname(accountHome))
  return stops
}

function collectAncestors(target: string, stopRoots: ReadonlySet<string>): string[] {
  const result: string[] = []
  let current = path.dirname(path.resolve(target))
  while (current && !stopRoots.has(current) && !isNixPath(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    result.push(current)
    current = parent
  }
  return result
}

function directSymlinkTargets(directory: string): string[] {
  const targets: string[] = []
  if (!existsSync(directory)) return targets
  try {
    for (const entry of readdirSync(directory)) {
      const full = path.join(directory, entry)
      try {
        const info = lstatSync(full)
        if (!info.isSymbolicLink()) continue
        const resolved = canonical(full)
        // Always protect the exact canonical symlink target (even under ~/.config/nix)
        // without ever denying its unrelated parent repository.
        if (resolved !== full) targets.push(resolved)
      } catch (error) {
        // An entry that vanished mid-scan (ENOENT/ENOTDIR) contributes no
        // target. Any other probe error could hide a symlink whose target
        // must be denied, so it fails closed instead of being ignored.
        if (isMissingComponent(error)) continue
        if (error instanceof ProtectedPathError) throw error
        throw new ProtectedPathError(
          full,
          `cannot inspect directory entry while collecting protected symlink targets (${probeErrorCode(error) ?? "unknown error"})`,
        )
      }
    }
  } catch (error) {
    // A directory that does not exist contributes no targets; an unreadable
    // one might hide a config symlink, so it fails closed.
    if (error instanceof ProtectedPathError) throw error
    if (isMissingComponent(error)) return targets
    throw new ProtectedPathError(
      directory,
      `cannot list directory while collecting protected symlink targets (${probeErrorCode(error) ?? "unknown error"})`,
    )
  }
  return targets
}

function resolveDbCandidates(
  rawValues: ReadonlyArray<string | undefined>,
  dataRoots: ReadonlyArray<string>,
): string[] {
  const resolved: string[] = []
  for (const raw of rawValues) {
    if (typeof raw !== "string" || raw.length === 0 || raw === ":memory:") continue
    if (path.isAbsolute(raw)) {
      resolved.push(raw)
      continue
    }
    // Relative OPENCODE_DB is resolved against the OpenCode data directory (matching CLI/Core)
    // and also against cwd in case a caller passed a cwd-relative path.
    for (const root of dataRoots) {
      resolved.push(path.resolve(root, raw))
    }
    resolved.push(path.resolve(raw))
  }
  return unique(resolved)
}

const activeDatabaseCounts = new Map<string, number>()

/**
 * Track a live file-backed OpenCode database path opened by this process so every
 * policy build (direct mutation guard, child sandbox, HTTP fs.write) always protects
 * the real opened DB regardless of relative OPENCODE_DB or child env overrides.
 * Returns a ref-counted release callback tied to the database layer scope.
 */
export function registerActiveDatabase(file: string): () => void {
  const canon = canonical(file)
  activeDatabaseCounts.set(canon, (activeDatabaseCounts.get(canon) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (activeDatabaseCounts.get(canon) ?? 0) - 1
    if (next <= 0) activeDatabaseCounts.delete(canon)
    else activeDatabaseCounts.set(canon, next)
  }
}

export function activeDatabases(): ReadonlyArray<string> {
  return [...activeDatabaseCounts.keys()]
}

function isLeafSymlink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch (error) {
    // A missing leaf is not a symlink. An uninspectable leaf might be one,
    // so it is treated as a symlink (unsafe) rather than as a plain path.
    if (isMissingComponent(error)) return false
    return true
  }
}

function isSafeAllowedDir(
  candidate: string,
  expectedParent: string | undefined,
  protectedSets: {
    readonly dataRoots: ReadonlyArray<string>
    readonly deniedDirs: ReadonlyArray<string>
    readonly deniedFiles: ReadonlyArray<string>
    readonly alwaysDeniedFiles: ReadonlyArray<string>
    readonly cloudStorageRoots: ReadonlyArray<string>
  },
): boolean {
  const lexical = path.resolve(candidate)
  // Never allow a symlinked allowlist folder entry itself (prevents chats -> backup / data / ~ escape).
  if (isLeafSymlink(lexical)) return false
  let canon: string
  try {
    canon = canonical(lexical)
  } catch {
    return false
  }
  const forms = unique([lexical, canon])
  const parentForms = new Set(expectedParent ? bothForms(expectedParent).map(normPath) : [])

  for (const form of forms) {
    // Refuse if equal to, inside, or containing any dataRoot (would reopen DB/protected data).
    for (const root of protectedSets.dataRoots) {
      if (isPathInside(root, form) || isStrictAncestor(form, root)) return false
    }
    if (
      isCloudStorageBackupPath(form, protectedSets.cloudStorageRoots) ||
      isCloudStorageBackupAncestor(form, protectedSets.cloudStorageRoots)
    ) {
      return false
    }
    // Refuse if equal to, inside, or containing any protected file or active DB/sidecar.
    for (const file of [...protectedSets.deniedFiles, ...protectedSets.alwaysDeniedFiles]) {
      if (normPath(form) === normPath(file) || isPathInside(form, file) || isPathInside(file, form)) return false
    }
    // Refuse if equal to or containing any deniedDir, or inside any deniedDir other than its own
    // expected OpenChamber parent (e.g. ~/.config/openchamber/chats is strictly inside ~/.config/openchamber).
    for (const dir of protectedSets.deniedDirs) {
      if (normPath(form) === normPath(dir) || isStrictAncestor(form, dir)) return false
      if (isPathInside(dir, form)) {
        const isExpectedParent = parentForms.has(normPath(dir)) && isStrictAncestor(dir, form)
        if (!isExpectedParent) return false
      }
    }
  }
  return true
}

export function buildPolicy(input: PolicyInput = {}): Policy {
  const env = input.env ?? process.env
  const serverEnv = process.env
  const accountHome = realAccountHome()
  const homes = unique([accountHome, input.home].filter((v): v is string => Boolean(v)))

  const rawDataRoots = unique([
    ...homes.map((home) => path.join(home, ".local", "share", "opencode")),
    ...(input.data ? [input.data] : []),
    ...(env.OPENCODE_DATA_DIR ? [env.OPENCODE_DATA_DIR] : []),
    ...(serverEnv.OPENCODE_DATA_DIR ? [serverEnv.OPENCODE_DATA_DIR] : []),
    ...(env.XDG_DATA_HOME ? [path.join(env.XDG_DATA_HOME, "opencode")] : []),
    ...(serverEnv.XDG_DATA_HOME ? [path.join(serverEnv.XDG_DATA_HOME, "opencode")] : []),
  ])
  const dataRoots = unique(rawDataRoots.flatMap(bothForms))

  const rawStateBases = unique([
    ...homes.map((home) => path.join(home, ".local", "state")),
    ...(input.state ? [path.dirname(input.state)] : []),
    ...(env.XDG_STATE_HOME ? [env.XDG_STATE_HOME] : []),
    ...(serverEnv.XDG_STATE_HOME ? [serverEnv.XDG_STATE_HOME] : []),
  ])

  const rawStateRoots = unique([
    ...homes.map((home) => path.join(home, ".local", "state", "opencode")),
    ...(input.state ? [input.state] : []),
    ...(env.OPENCODE_STATE_DIR ? [env.OPENCODE_STATE_DIR] : []),
    ...(serverEnv.OPENCODE_STATE_DIR ? [serverEnv.OPENCODE_STATE_DIR] : []),
    ...(env.XDG_STATE_HOME ? [path.join(env.XDG_STATE_HOME, "opencode")] : []),
    ...(serverEnv.XDG_STATE_HOME ? [path.join(serverEnv.XDG_STATE_HOME, "opencode")] : []),
    // Machine DB-guard & Litestream replica metadata roots (quarantine marker, watermark,
    // log-offset, alert-*, replica state) — denied subtrees so agents cannot defeat the start gate.
    ...rawStateBases.flatMap((base) => [
      path.join(base, "opencode-db-guard"),
      path.join(base, "opencode-litestream"),
    ]),
  ])

  const rawConfigRoots = unique([
    ...homes.map((home) => path.join(home, ".config", "opencode")),
    ...(input.config ? [input.config] : []),
    ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : []),
    ...(serverEnv.OPENCODE_CONFIG_DIR ? [serverEnv.OPENCODE_CONFIG_DIR] : []),
    ...(env.XDG_CONFIG_HOME ? [path.join(env.XDG_CONFIG_HOME, "opencode")] : []),
    ...(serverEnv.XDG_CONFIG_HOME ? [path.join(serverEnv.XDG_CONFIG_HOME, "opencode")] : []),
  ])

  const rawOpenChamberDataRoots = unique([
    ...homes.flatMap((home) => [
      path.join(home, ".config", "openchamber"),
      path.join(home, ".config", "openchamber-dev"),
      path.join(home, ".local", "share", "openchamber"),
      path.join(home, ".local", "state", "openchamber"),
      path.join(home, ".openchamber"),
      path.join(home, ".config", "OpenChamber"),
    ]),
    ...(env.OPENCHAMBER_DATA_DIR ? [env.OPENCHAMBER_DATA_DIR] : []),
    ...(env.XDG_CONFIG_HOME ? [path.join(env.XDG_CONFIG_HOME, "openchamber")] : []),
    ...(env.XDG_DATA_HOME ? [path.join(env.XDG_DATA_HOME, "openchamber")] : []),
    ...(env.XDG_STATE_HOME ? [path.join(env.XDG_STATE_HOME, "openchamber")] : []),
  ])

  const appSupportRoots = homes.flatMap((home) =>
    ["OpenCode", "opencode", "OpenChamber", "OpenChamber Dev", "openchamber", "ai.opencode.desktop", "ai.opencode.desktop.dev"].map(
      (name) => path.join(home, "Library", "Application Support", name),
    ),
  )

  const dbCandidates = resolveDbCandidates(
    [
      input.database,
      ...(input.databases ?? []),
      ...activeDatabaseCounts.keys(),
      env.OPENCODE_DB,
      serverEnv.OPENCODE_DB,
    ],
    rawDataRoots,
  )
  const alwaysDeniedFiles = unique(dbCandidates.flatMap((db) => dbSiblings(db).flatMap(bothForms)))

  // Litestream sidecar directories next to default and active DBs (`<db-dir>/.<db-basename>-litestream/`).
  // Protected as denied subtrees (not just filename regex) so files inside them are also denied.
  const litestreamDirs = unique([
    ...rawDataRoots.map((root) => path.join(root, ".opencode.db-litestream")),
    ...dbCandidates.map((db) => path.join(path.dirname(db), `.${path.basename(db)}-litestream`)),
  ])

  const deniedDirCandidates: string[] = [
    ...rawDataRoots.flatMap((root) => SERVER_OWNED_DATA_DIRS.map((sub) => path.join(root, sub))),
    ...litestreamDirs,
    ...rawStateRoots,
    ...rawConfigRoots,
    ...rawOpenChamberDataRoots,
    ...(env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY ? [env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY] : []),
    ...appSupportRoots,
  ]

  // Expand both lexical and canonical forms for denied dirs, guarding against accidentally
  // denying a whole Nix store or ~/.config/nix repository via a directory symlink.
  const deniedDirs = unique(
    deniedDirCandidates.flatMap((dir) => {
      const resolved = path.resolve(dir)
      const canon = canonical(resolved)
      if (canon === resolved) return [resolved]
      if (isNixPath(canon)) return [resolved]
      return [resolved, canon]
    }),
  )

  const configSymlinkFiles = unique(rawConfigRoots.flatMap((dir) => directSymlinkTargets(dir)))

  const deniedFiles = unique(
    [
      ...rawDataRoots.flatMap((root) => SERVER_OWNED_DATA_FILES.map((name) => path.join(root, name))),
      ...configSymlinkFiles,
      ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []),
      ...(serverEnv.OPENCODE_CONFIG ? [serverEnv.OPENCODE_CONFIG] : []),
    ].flatMap(bothForms),
  )

  // Off-machine cloud backup roots (<home>/Library/CloudStorage/<any single provider>/opencode-backup/).
  // Never hard-code a provider name and never enumerate CloudStorage (which can trigger File Provider
  // hydration); only the opencode-backup subtree under any single provider folder is denied.
  const cloudStorageRoots = unique(homes.flatMap((home) => bothForms(path.join(home, "Library", "CloudStorage"))))

  // Explicit allowlist under OpenChamber config/data dirs for Chat session folders.
  // Every candidate is validated so a symlinked or misconfigured chats dir can NEVER reopen
  // any protected file, directory, or ancestor containing protected paths.
  const allowedChatParents = unique([
    ...homes.flatMap((home) => [
      path.join(home, ".config", "openchamber"),
      path.join(home, ".config", "openchamber-dev"),
    ]),
    ...(env.OPENCHAMBER_DATA_DIR ? [env.OPENCHAMBER_DATA_DIR] : []),
  ])
  const protectedSets = { dataRoots, deniedDirs, deniedFiles, alwaysDeniedFiles, cloudStorageRoots }
  const allowedCandidates: Array<{ readonly dir: string; readonly parent?: string }> = [
    ...allowedChatParents.map((parent) => ({ dir: path.join(parent, "chats"), parent })),
    ...(env.OPENCHAMBER_CHATS_DIR ? [{ dir: env.OPENCHAMBER_CHATS_DIR }] : []),
  ]
  const allowedDirs = unique(
    allowedCandidates
      .filter((entry) => isSafeAllowedDir(entry.dir, entry.parent, protectedSets))
      .flatMap((entry) => bothForms(entry.dir)),
  )

  // Ancestor metadata protection: deny rename/unlink/replacement of protected ancestor dirs
  // (up through the stable anchor) without blocking descendant writes in allowlisted subdirs.
  const stopRoots = ancestorStopRoots(accountHome, env)
  const ancestorTargets = [
    ...rawDataRoots.map((root) => path.join(root, "opencode.db")),
    ...rawStateRoots,
    ...rawConfigRoots,
    ...rawOpenChamberDataRoots,
    ...dbCandidates,
  ]
  const protectedAncestors = unique(
    ancestorTargets.flatMap((target) => {
      const forms = bothForms(target).filter((form) => !isNixPath(form))
      return forms.flatMap((form) => collectAncestors(form, stopRoots))
    }),
  )

  return {
    dataRoots,
    deniedDirs,
    deniedFiles,
    alwaysDeniedFiles,
    allowedDirs,
    protectedAncestors,
    cloudStorageRoots,
  }
}

function matchesDirectDeny(candidate: string, policy: Policy): string | undefined {
  const normalized = normPath(candidate)
  for (const file of policy.alwaysDeniedFiles) {
    if (normalized === normPath(file)) return "active database or sidecar file"
  }
  if (isCloudStorageBackupPath(candidate, policy.cloudStorageRoots)) {
    return "off-machine cloud backup directory (Library/CloudStorage/*/opencode-backup)"
  }
  const parentNormalized = normPath(path.dirname(candidate))
  const baseName = path.basename(candidate)
  for (const root of policy.dataRoots) {
    if (parentNormalized === normPath(root) && isDbFileName(baseName)) {
      return "database or sidecar file in protected data directory"
    }
  }
  for (const file of policy.deniedFiles) {
    if (normalized === normPath(file)) return "server-owned protected file"
  }
  // Reject unlinking, replacing, or renaming an allowlist folder entry itself (blocks symlink swaps).
  for (const dir of policy.allowedDirs) {
    if (normalized === normPath(dir)) return `allowlist directory entry ${dir} (locked against symlink replacement)`
  }
  const inAllowed = policy.allowedDirs.some((dir) => isStrictAncestor(dir, candidate))
  if (!inAllowed) {
    for (const dir of policy.deniedDirs) {
      if (isPathInside(dir, candidate)) return `inside protected directory ${dir}`
    }
  }
  // Reject deleting, replacing, or renaming an ancestor directory that contains protected paths.
  for (const protectedPath of [
    ...policy.alwaysDeniedFiles,
    ...policy.deniedFiles,
    ...policy.deniedDirs,
    ...policy.dataRoots,
  ]) {
    if (isStrictAncestor(candidate, protectedPath)) {
      return `ancestor directory containing protected path ${protectedPath}`
    }
  }
  return undefined
}

function fileIdentity(file: string): string | undefined {
  try {
    const info = statSync(file)
    return `${info.dev}:${info.ino}`
  } catch (error) {
    // A missing file has no identity to match. Any other stat error leaves
    // a possible inode alias unproven, so it fails closed instead of
    // silently skipping the identity check.
    if (isMissingComponent(error)) return undefined
    throw new ProtectedPathError(
      file,
      `cannot stat file while checking inode identity (${probeErrorCode(error) ?? "unknown error"})`,
    )
  }
}

function matchesDeviceInodeDeny(resolved: string, policy: Policy): string | undefined {
  const targetId = fileIdentity(resolved)
  if (targetId) {
    for (const file of policy.alwaysDeniedFiles) {
      if (fileIdentity(file) === targetId) return `same inode as active database/sidecar ${file}`
    }
    for (const file of policy.deniedFiles) {
      if (fileIdentity(file) === targetId) return `same inode as protected file ${file}`
    }
  }

  // Match existing parent directory against protected dataRoots by (dev, ino) so case-variant
  // or bind-aliased data directory names cannot bypass DB filename protection even for new files.
  const parentId = fileIdentity(path.dirname(resolved))
  if (parentId && isDbFileName(path.basename(resolved))) {
    for (const root of policy.dataRoots) {
      if (fileIdentity(root) === parentId) {
        return `database or sidecar file inside protected data directory ${root}`
      }
    }
  }

  // Walk existing ancestors (including target itself when it exists as a directory) and compare
  // (dev, ino) against allowedDirs (closest allowlist wins) and deniedDirs / protectedAncestors.
  const allowedIds = new Set<string>()
  for (const dir of policy.allowedDirs) {
    const id = fileIdentity(dir)
    if (id) allowedIds.add(id)
  }
  const deniedDirIds = new Map<string, string>()
  for (const dir of policy.deniedDirs) {
    // Preserve Nix-path exclusion: never follow a symlinked config dir into /nix or ~/.config/nix
    // and add the Nix store/repo directory's (dev, ino) to deniedDirIds.
    if (isNixPath(canonical(dir))) continue
    const id = fileIdentity(dir)
    if (id && !deniedDirIds.has(id)) deniedDirIds.set(id, dir)
  }
  const ancestorIds = new Set<string>()
  if (targetId) {
    for (const ancestor of [...policy.protectedAncestors, ...policy.dataRoots]) {
      const id = fileIdentity(ancestor)
      if (id) ancestorIds.add(id)
    }
    if (ancestorIds.has(targetId)) {
      return "same inode as protected ancestor directory"
    }
  }

  let cursor = resolved
  while (true) {
    const id = fileIdentity(cursor)
    if (id) {
      // Only descendants strictly inside an allowedDir inherit the allowlist (never the folder entry itself).
      if (cursor !== resolved && allowedIds.has(id)) return undefined
      const deniedDir = deniedDirIds.get(id)
      if (deniedDir) return `same inode subtree as protected directory ${deniedDir}`
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  return undefined
}

/**
 * Refuse direct in-process file mutation against any protected path, case-variant or device+inode
 * alias, symlink escape (including dangling symlinks), relative escape, ancestor containing
 * protected paths, or any multiply-linked regular file (nlink > 1, which can alias a protected
 * inode outside protected subtrees).
 */
export function assertWritable(targetPath: string, policy: Policy): void {
  const lexical = path.resolve(targetPath)
  const resolved = canonical(lexical)

  const lexicalHit = matchesDirectDeny(lexical, policy)
  if (lexicalHit) throw new ProtectedPathError(targetPath, lexicalHit)

  if (resolved !== lexical) {
    const canonicalHit = matchesDirectDeny(resolved, policy)
    if (canonicalHit) throw new ProtectedPathError(targetPath, `resolves to ${resolved} (${canonicalHit})`)
  }

  const inodeHit = matchesDeviceInodeDeny(resolved, policy)
  if (inodeHit) throw new ProtectedPathError(targetPath, inodeHit)

  // Fail-closed hardlink defense: refuse mutating any multiply-linked regular file (nlink > 1)
  // rather than relying on a bounded directory scan that could miss deep protected-state links.
  try {
    const info = statSync(resolved)
    if (info.isFile() && info.nlink > 1) {
      throw new ProtectedPathError(
        targetPath,
        `refusing to mutate multiply-linked regular file (nlink=${info.nlink}) because hardlink aliases can bypass path-based protection`,
      )
    }
  } catch (error) {
    if (error instanceof ProtectedPathError) throw error
    // ENOENT / ENOTDIR on new file creation is fine; lexical + dangling-symlink canonical + inode checks already passed.
    // Any other stat error leaves a possible hardlink alias unproven, so it fails closed.
    if (!isMissingComponent(error))
      throw new ProtectedPathError(
        targetPath,
        `cannot stat file while checking hardlink aliases (${probeErrorCode(error) ?? "unknown error"})`,
      )
  }
}

/**
 * Refuse symlinks and multiply-linked (nlink > 1) protected DB/sidecar/owner/handover files
 * before the server opens or mutates them.
 */
export function assertNotAliased(filename: string, label = "protected file"): void {
  let info
  try {
    info = lstatSync(filename)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
  if (info.isSymbolicLink()) {
    throw new ProtectedPathError(filename, `refusing symlink for ${label}`)
  }
  if (!info.isFile()) {
    throw new ProtectedPathError(filename, `refusing non-regular file for ${label}`)
  }
  if (info.nlink > 1) {
    throw new ProtectedPathError(filename, `refusing multiply-linked (nlink=${info.nlink}) ${label}`)
  }
}

export function stripChildEnv(
  env: Readonly<Record<string, string | undefined>>,
  policy?: Policy,
): Record<string, string> {
  const stripped = new Set(STRIPPED_CHILD_ENV_KEYS.map((key) => key.toUpperCase()))
  const xdgSet = new Set<string>(XDG_KEYS)
  const resolvedPolicy = policy ?? buildPolicy({ env })
  const protectedXdgTargets = [
    ...resolvedPolicy.dataRoots,
    ...resolvedPolicy.deniedDirs,
  ]
  const output: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (stripped.has(upper)) continue
    if (xdgSet.has(upper)) {
      const canon = canonical(value)
      if (
        protectedXdgTargets.some((root) => isPathInside(root, canon)) ||
        isCloudStorageBackupPath(canon, resolvedPolicy.cloudStorageRoots)
      ) {
        continue
      }
    }
    output[key] = value
  }
  return output
}

function escapePosixEre(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function caseInsensitivePosixEre(value: string): string {
  let out = ""
  for (const ch of value) {
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`
    } else {
      out += escapePosixEre(ch)
    }
  }
  return out
}

function caseInsensitiveLeafRegex(file: string): string {
  const dir = path.dirname(file)
  const base = path.basename(file)
  const escapedDir = escapePosixEre(dir)
  return `^${escapedDir}/${caseInsensitivePosixEre(base)}$`
}

function cloudStorageRootRegex(root: string): string {
  const base = path.basename(root)
  const parent = path.dirname(root)
  if (base.toLowerCase() === "cloudstorage" && path.basename(parent).toLowerCase() === "library") {
    const grandParent = path.dirname(parent)
    const prefix = grandParent === path.sep ? "" : escapePosixEre(grandParent)
    return `${prefix}/${caseInsensitivePosixEre("Library")}/${caseInsensitivePosixEre("CloudStorage")}`
  }
  return escapePosixEre(root)
}

function cloudBackupSubtreeRegex(root: string): string {
  return `^${cloudStorageRootRegex(root)}/[^/]+/${caseInsensitivePosixEre(CLOUD_BACKUP_DIR_NAME)}(/|$)`
}

function cloudBackupEntryRegex(root: string): string {
  return `^${cloudStorageRootRegex(root)}/[^/]+/${caseInsensitivePosixEre(CLOUD_BACKUP_DIR_NAME)}$`
}

function formatSbplRegex(pattern: string): string {
  // Seatbelt SBPL #"..." regex literals interpret backslashes as regex escapes directly.
  // Using JSON.stringify would double-escape `\.` into `\\.`, which matches a literal backslash instead of a dot.
  return `#"${pattern.replaceAll('"', '\\"')}"`
}

/**
 * Build macOS Seatbelt SBPL deny-write policy (reads allowed everywhere).
 * Uses POSIX ERE groups `(...)` and per-letter `[aA]` classes (Seatbelt has no `/i` flag)
 * so both existing and newly-created case-variant leaf filenames (e.g. `OPENCODE.DB-WAL`,
 * `Opencode-canary.DB`, `AUTH.JSON`) are denied on case-insensitive APFS volumes.
 */
export function buildMacosSandboxProfile(policy: Policy): string {
  const lines: string[] = ["(version 1)", "(allow default)"]

  // 1. Deny directories that contain allowlisted subfolders (e.g. ~/.config/openchamber) before allows.
  for (const dir of policy.deniedDirs) {
    lines.push(`(deny file-write* (subpath ${JSON.stringify(dir)}))`)
  }

  // 2. Explicit allowlist for validated non-symlink OpenChamber chats/ folders (last-match wins in SBPL).
  for (const dir of policy.allowedDirs) {
    lines.push(`(allow file-write* (subpath ${JSON.stringify(dir)}))`)
  }

  // 3. Emit ALL protective denies AFTER allows (last-match wins) so no allow rule can ever reopen
  // protected directories, files, data-root DB patterns, or active DBs.
  for (const dir of policy.deniedDirs) {
    if (policy.allowedDirs.some((allowed) => isStrictAncestor(dir, allowed))) continue
    lines.push(`(deny file-write* (subpath ${JSON.stringify(dir)}))`)
  }
  for (const file of policy.deniedFiles) {
    lines.push(`(deny file-write* (literal ${JSON.stringify(file)}))`)
    lines.push(`(deny file-write* (regex ${formatSbplRegex(caseInsensitiveLeafRegex(file))}))`)
  }
  for (const root of policy.dataRoots) {
    const escaped = escapePosixEre(root)
    // POSIX ERE: no non-capturing (?:...) groups; case-insensitive per-letter classes for APFS leaf creations.
    const pattern = `^${escaped}/([oO][pP][eE][nN][cC][oO][dD][eE][^/]*\\.[dD][bB][^/]*|[^/]+\\.([dD][bB]|[sS][qQ][lL][iI][tT][eE]|[sS][qQ][lL][iI][tT][eE]3)[^/]*)$`
    lines.push(`(deny file-write* (regex ${formatSbplRegex(pattern)}))`)
  }

  // Active DB & siblings always denied after allow rules (both literal and case-insensitive leaf regex).
  for (const file of policy.alwaysDeniedFiles) {
    lines.push(`(deny file-write* (literal ${JSON.stringify(file)}))`)
    lines.push(`(deny file-write* (regex ${formatSbplRegex(caseInsensitiveLeafRegex(file))}))`)
  }

  // Off-machine cloud backup subtrees (<home>/Library/CloudStorage/<any single dir>/opencode-backup/).
  // Single-component wildcard keeps sibling cloud folders writable while protecting all backup
  // contents (litestream/, full/, db/, state/) without hard-coding any provider name.
  for (const root of policy.cloudStorageRoots) {
    lines.push(`(deny file-write* (regex ${formatSbplRegex(cloudBackupSubtreeRegex(root))}))`)
  }

  // 4. Lock allowlist folder entries themselves (e.g. chats/) against unlink/rename/symlink swaps
  // while still permitting file creation/writes inside them, and lock all protected ancestors
  // and cloud opencode-backup directory entries against rename/unlink/replacement.
  for (const locked of unique([...policy.allowedDirs, ...policy.protectedAncestors])) {
    lines.push(`(deny file-write-unlink (literal ${JSON.stringify(locked)}))`)
    lines.push(`(deny file-write-create (literal ${JSON.stringify(locked)}))`)
  }
  for (const root of policy.cloudStorageRoots) {
    const entryRegex = formatSbplRegex(cloudBackupEntryRegex(root))
    lines.push(`(deny file-write-unlink (regex ${entryRegex}))`)
    lines.push(`(deny file-write-create (regex ${entryRegex}))`)
  }

  lines.push("")
  return lines.join("\n")
}

// Mark all open non-stdio file descriptors (>= 3) FD_CLOEXEC so children never inherit
// writable server descriptors (e.g. SQLite DB or open files). Uses non-variadic 2-arg
// ioctl(fd, FIOCLEX) instead of variadic fcntl(fd, F_SETFD, ...) to avoid Apple Silicon
// ARM64 variadic-argument stack ABI mismatches. Tries platform-appropriate libc sonames
// (glibc + musl on Linux, libSystem on macOS) and degrades cleanly for this optional hygiene
// step when running under non-Bun runtimes or exotic libc environments without FFI.
const F_GETFD = 1
const FD_CLOEXEC = 1
const FIOCLEX = process.platform === "darwin" ? 0x20006601n : 0x5451n

interface PosixCloexec {
  readonly library: string
  readonly getfd: (fd: number, cmd: number) => number
  readonly ioctl: (fd: number, req: bigint) => number
}
let posixCloexec: PosixCloexec | null | undefined

export interface CloexecResult {
  readonly applied: boolean
  readonly marked: number
  readonly library?: string
  readonly reason?: string
}

export function cloexecLibraryCandidates(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  if (platform === "darwin") return ["libSystem.B.dylib"]
  if (platform === "linux") {
    const muslArch =
      arch === "x64"
        ? "x86_64"
        : arch === "arm64"
          ? "aarch64"
          : arch === "arm"
            ? "armhf"
            : arch
    return unique([
      "libc.so.6",
      `libc.musl-${muslArch}.so.1`,
      `ld-musl-${muslArch}.so.1`,
      "libc.so",
      "libc.so.0",
    ])
  }
  return []
}

function loadCloexec(candidates?: ReadonlyArray<string>): PosixCloexec | null {
  if (!candidates && posixCloexec !== undefined) return posixCloexec
  if (process.platform === "win32") {
    if (!candidates) posixCloexec = null
    return null
  }
  const ffi = loadBunFfi()
  if (!ffi) {
    if (!candidates) posixCloexec = null
    return null
  }
  const names = candidates ?? cloexecLibraryCandidates()
  let loaded: PosixCloexec | null = null
  for (const libName of names) {
    try {
      const lib = ffi.dlopen(libName, {
        fcntl: { args: [ffi.FFIType.i32, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
        ioctl: { args: [ffi.FFIType.i32, ffi.FFIType.u64], returns: ffi.FFIType.i32 },
      })
      loaded = {
        library: libName,
        getfd: (fd, cmd) => lib.symbols.fcntl(fd, cmd),
        ioctl: (fd, req) => lib.symbols.ioctl(fd, req),
      }
      break
    } catch {
      // Try next platform libc soname candidate (e.g. Alpine/musl when libc.so.6 is absent).
    }
  }
  if (!candidates) posixCloexec = loaded
  return loaded
}

export function markNonStdioCloexec(options?: {
  readonly candidates?: ReadonlyArray<string>
  readonly strict?: boolean
}): CloexecResult {
  if (process.platform === "win32") return { applied: false, marked: 0, reason: "win32" }
  const ops = loadCloexec(options?.candidates)
  if (!ops) {
    const reason = "POSIX ioctl/fcntl FFI unavailable for this runtime or libc"
    if (options?.strict) {
      throw new ChildSandboxError(
        `Fail-closed: unable to load POSIX ioctl/fcntl to enforce FD_CLOEXEC on non-stdio descriptors before child spawn (${reason})`,
      )
    }
    return { applied: false, marked: 0, reason }
  }
  const fdDir = process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd"
  let entries: string[]
  try {
    entries = readdirSync(fdDir)
  } catch (cause) {
    if (options?.strict) {
      throw new ChildSandboxError(`Fail-closed: unable to inspect open descriptors in ${fdDir}`, { cause })
    }
    return { applied: false, marked: 0, library: ops.library, reason: `unable to inspect ${fdDir}` }
  }
  let marked = 0
  for (const entry of entries) {
    const fd = Number(entry)
    if (!Number.isInteger(fd) || fd < 3) continue
    const flags = ops.getfd(fd, F_GETFD)
    // Negative means the descriptor closed concurrently (e.g., readdirSync's own dir fd).
    if (flags < 0) continue
    if ((flags & FD_CLOEXEC) !== 0) continue
    const rc = ops.ioctl(fd, FIOCLEX)
    if (rc < 0 && ops.getfd(fd, F_GETFD) >= 0) {
      throw new ChildSandboxError(`Fail-closed: ioctl(FIOCLEX) failed for descriptor ${fd}`)
    }
    const verified = ops.getfd(fd, F_GETFD)
    if (verified >= 0 && (verified & FD_CLOEXEC) === 0) {
      throw new ChildSandboxError(`Fail-closed: descriptor ${fd} still lacks FD_CLOEXEC after FIOCLEX`)
    }
    marked += 1
  }
  return { applied: true, marked, library: ops.library }
}

export function isNestedSandboxApplyFailure(exitCode: number | undefined, output: string | undefined): boolean {
  if (exitCode !== 71 && exitCode !== undefined) return false
  if (!output) return false
  return /sandbox_apply:\s*Operation not permitted/i.test(output)
}

export function diagnoseSandboxFailure(exitCode: number | undefined, output: string | undefined): string | undefined {
  if (!isNestedSandboxApplyFailure(exitCode, output)) return undefined
  return (
    "macOS child deny-write sandbox failed to start (exit 71: sandbox_apply: Operation not permitted). " +
    "This OpenCode server process is already running inside an outer macOS Seatbelt sandbox whose policy prevents applying a different nested child sandbox profile. " +
    "Run the OpenCode server outside a conflicting outer sandbox-exec profile so per-child deny-write enforcement can initialize."
  )
}

export type LaunchOrigin = "user" | "agent"

/**
 * Decide whether a subprocess launch gets the macOS deny-write child sandbox based on WHO
 * started it. Only an explicit `"user"` origin (a user's own interactive terminal or direct
 * user-run shell action) runs outside the macOS sandbox so nested sandboxes (e.g. Claude Code),
 * config edits, and the opencode CLI keep working. `"agent"` and unknown/omitted origins
 * always fail closed (sandboxed). Never gated by an environment variable.
 */
export function shouldSandboxOrigin(origin: LaunchOrigin | undefined): boolean {
  return origin !== "user"
}

export function wrapChildCommand(
  program: string,
  args: ReadonlyArray<string>,
  policy: Policy,
  options?: {
    readonly platform?: NodeJS.Platform
    readonly sandboxExecutable?: string
    readonly cloexecCandidates?: ReadonlyArray<string>
    /**
     * Whether the spawner itself is proven to close inherited non-stdio FDs on exec
     * (e.g. Node/Electron libuv `child_process` on macOS via `POSIX_SPAWN_CLOEXEC_DEFAULT`).
     * Defaults to `true` only on macOS under Node (`!("Bun" in globalThis)` with
     * `process.versions.node`); callers using non-`child_process` spawners (e.g. native PTY)
     * pass `false` so missing FFI fails closed.
     */
    readonly spawnerClosesNonStdioFds?: boolean
  },
): { readonly command: string; readonly args: string[] } {
  const platform = options?.platform ?? process.platform
  const runningOnNode = !("Bun" in globalThis) && typeof process.versions?.node === "string"
  const spawnerCloses = options?.spawnerClosesNonStdioFds ?? (runningOnNode && platform === "darwin")
  // On macOS tool-child wraps, fail closed unless FFI FD_CLOEXEC marking succeeds OR the
  // launch goes through a proven-closing spawner (Node's child_process).
  markNonStdioCloexec({
    strict: platform === "darwin" && !spawnerCloses,
    candidates: options?.cloexecCandidates,
  })
  if (platform !== "darwin") {
    return { command: program, args: [...args] }
  }
  const sandboxExec = options?.sandboxExecutable ?? MACOS_SANDBOX_EXEC
  try {
    accessSync(sandboxExec, constants.X_OK)
  } catch (cause) {
    throw new ChildSandboxError(
      `Fail-closed: macOS child deny-write sandbox binary ${sandboxExec} is unavailable or not executable`,
      { cause },
    )
  }
  const profile = buildMacosSandboxProfile(policy)
  return {
    command: sandboxExec,
    args: ["-p", profile, "--", program, ...args],
  }
}
