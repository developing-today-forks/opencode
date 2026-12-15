export * as ProtectedPaths from "./protected-paths.js"

import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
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

const DB_FILENAME_REGEX = /^(?:opencode[^/]*\.db[^/]*|[^/]+\.(?:db|sqlite|sqlite3)[^/]*)$/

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
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface Policy {
  readonly dataRoots: ReadonlyArray<string>
  readonly deniedDirs: ReadonlyArray<string>
  readonly deniedFiles: ReadonlyArray<string>
  readonly alwaysDeniedFiles: ReadonlyArray<string>
  readonly allowedDirs: ReadonlyArray<string>
  readonly protectedAncestors: ReadonlyArray<string>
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

/**
 * Resolve a path canonically even when the target or intermediate directories do not exist yet,
 * including dangling symlinks at any ancestor or leaf component.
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
      } catch {
        // Component does not exist yet: keep remaining lexical segments appended to canonical prefix.
        return path.join(prefix, ...segments.slice(index))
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
    if (!expanded) return prefix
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

export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
}

export function isStrictAncestor(ancestor: string, descendant: string): boolean {
  const rel = path.relative(ancestor, descendant)
  return rel !== "" && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)
}

function isDbFileName(name: string): boolean {
  return DB_FILENAME_REGEX.test(name)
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
      } catch {
        // Ignore unreadable entries.
      }
    }
  } catch {
    // Ignore unreadable directories.
  }
  return targets
}

export function buildPolicy(input: PolicyInput = {}): Policy {
  const env = input.env ?? process.env
  const accountHome = realAccountHome()
  const homes = unique([accountHome, input.home].filter((v): v is string => Boolean(v)))

  const rawDataRoots = unique([
    ...homes.map((home) => path.join(home, ".local", "share", "opencode")),
    ...(input.data ? [input.data] : []),
    ...(env.OPENCODE_DATA_DIR ? [env.OPENCODE_DATA_DIR] : []),
    ...(env.XDG_DATA_HOME ? [path.join(env.XDG_DATA_HOME, "opencode")] : []),
  ])
  const dataRoots = unique(rawDataRoots.flatMap(bothForms))

  const rawStateRoots = unique([
    ...homes.map((home) => path.join(home, ".local", "state", "opencode")),
    ...(input.state ? [input.state] : []),
    ...(env.OPENCODE_STATE_DIR ? [env.OPENCODE_STATE_DIR] : []),
    ...(env.XDG_STATE_HOME ? [path.join(env.XDG_STATE_HOME, "opencode")] : []),
  ])

  const rawConfigRoots = unique([
    ...homes.map((home) => path.join(home, ".config", "opencode")),
    ...(input.config ? [input.config] : []),
    ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : []),
    ...(env.XDG_CONFIG_HOME ? [path.join(env.XDG_CONFIG_HOME, "opencode")] : []),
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

  const deniedDirCandidates: string[] = [
    ...rawDataRoots.flatMap((root) => SERVER_OWNED_DATA_DIRS.map((sub) => path.join(root, sub))),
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
    ].flatMap(bothForms),
  )

  const dbCandidates = unique(
    [input.database, env.OPENCODE_DB].filter(
      (v): v is string => typeof v === "string" && v.length > 0 && v !== ":memory:" && path.isAbsolute(v),
    ),
  )
  const alwaysDeniedFiles = unique(dbCandidates.flatMap((db) => dbSiblings(db).flatMap(bothForms)))

  // Explicit allowlist under OpenChamber config/data dirs for Chat session folders.
  const allowedChatParents = unique([
    ...homes.flatMap((home) => [
      path.join(home, ".config", "openchamber"),
      path.join(home, ".config", "openchamber-dev"),
    ]),
    ...(env.OPENCHAMBER_DATA_DIR ? [env.OPENCHAMBER_DATA_DIR] : []),
  ])
  const allowedDirs = unique(
    [
      ...allowedChatParents.map((dir) => path.join(dir, "chats")),
      ...(env.OPENCHAMBER_CHATS_DIR ? [env.OPENCHAMBER_CHATS_DIR] : []),
    ].flatMap(bothForms),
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
  }
}

function matchesDirectDeny(candidate: string, policy: Policy): string | undefined {
  for (const file of policy.alwaysDeniedFiles) {
    if (candidate === file) return "active database or sidecar file"
  }
  for (const root of policy.dataRoots) {
    if (path.dirname(candidate) === root && isDbFileName(path.basename(candidate))) {
      return "database or sidecar file in protected data directory"
    }
  }
  for (const file of policy.deniedFiles) {
    if (candidate === file) return "server-owned protected file"
  }
  const inAllowed = policy.allowedDirs.some((dir) => isPathInside(dir, candidate))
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

/**
 * Refuse direct in-process file mutation against any protected path, symlink escape
 * (including dangling symlinks), relative escape, ancestor containing protected paths,
 * or any multiply-linked regular file (nlink > 1, which can alias a protected inode outside
 * protected subtrees).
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
    // ENOENT / ENOTDIR on new file creation is fine; lexical + dangling-symlink canonical checks already passed.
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
      if (protectedXdgTargets.some((root) => isPathInside(root, canon))) continue
    }
    output[key] = value
  }
  return output
}

function escapePosixEre(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function formatSbplRegex(pattern: string): string {
  // Seatbelt SBPL #"..." regex literals interpret backslashes as regex escapes directly.
  // Using JSON.stringify would double-escape `\.` into `\\.`, which matches a literal backslash instead of a dot.
  return `#"${pattern.replaceAll('"', '\\"')}"`
}

/**
 * Build macOS Seatbelt SBPL deny-write policy (reads allowed everywhere).
 * Uses POSIX ERE groups `(...)` — never PCRE `(?:...)` which sandbox-exec rejects with exit 71.
 */
export function buildMacosSandboxProfile(policy: Policy): string {
  const lines: string[] = ["(version 1)", "(allow default)"]

  for (const dir of policy.deniedDirs) {
    lines.push(`(deny file-write* (subpath ${JSON.stringify(dir)}))`)
  }
  for (const file of policy.deniedFiles) {
    lines.push(`(deny file-write* (literal ${JSON.stringify(file)}))`)
  }
  for (const root of policy.dataRoots) {
    const escaped = escapePosixEre(root)
    // POSIX ERE: no non-capturing (?:...) groups; raw SBPL #"..." literal with single backslashes.
    const pattern = `^${escaped}/(opencode[^/]*\\.db[^/]*|[^/]+\\.(db|sqlite|sqlite3)[^/]*)$`
    lines.push(`(deny file-write* (regex ${formatSbplRegex(pattern)}))`)
  }

  // Explicit allowlist for OpenChamber chats/ (last-match wins in Seatbelt SBPL).
  for (const dir of policy.allowedDirs) {
    lines.push(`(allow file-write* (subpath ${JSON.stringify(dir)}))`)
  }

  // Active DB & siblings always denied after allow rules.
  for (const file of policy.alwaysDeniedFiles) {
    lines.push(`(deny file-write* (literal ${JSON.stringify(file)}))`)
  }

  // Ancestor metadata protection: block rename/unlink/replacement of ancestor dirs
  // containing protected paths while allowing descendant writes in allowlisted subdirs.
  for (const ancestor of policy.protectedAncestors) {
    lines.push(`(deny file-write-unlink (literal ${JSON.stringify(ancestor)}))`)
    lines.push(`(deny file-write-create (literal ${JSON.stringify(ancestor)}))`)
  }

  lines.push("")
  return lines.join("\n")
}

// Mark all open non-stdio file descriptors (>= 3) FD_CLOEXEC so children never inherit
// writable server descriptors (e.g. SQLite DB or open files). Uses non-variadic 2-arg
// ioctl(fd, FIOCLEX) instead of variadic fcntl(fd, F_SETFD, ...) to avoid Apple Silicon
// ARM64 variadic-argument stack ABI mismatches. Fails closed on POSIX if enforcement fails.
const F_GETFD = 1
const FD_CLOEXEC = 1
const FIOCLEX = process.platform === "darwin" ? 0x20006601n : 0x5451n

interface PosixCloexec {
  readonly getfd: (fd: number, cmd: number) => number
  readonly ioctl: (fd: number, req: bigint) => number
}
let posixCloexec: PosixCloexec | null | undefined

function loadCloexec(): PosixCloexec | null {
  if (posixCloexec !== undefined) return posixCloexec
  if (process.platform === "win32") {
    posixCloexec = null
    return null
  }
  const ffi = loadBunFfi()
  if (!ffi) {
    posixCloexec = null
    return null
  }
  try {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6"
    const lib = ffi.dlopen(libName, {
      fcntl: { args: [ffi.FFIType.i32, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
      ioctl: { args: [ffi.FFIType.i32, ffi.FFIType.u64], returns: ffi.FFIType.i32 },
    })
    posixCloexec = {
      getfd: (fd, cmd) => lib.symbols.fcntl(fd, cmd),
      ioctl: (fd, req) => lib.symbols.ioctl(fd, req),
    }
  } catch {
    posixCloexec = null
  }
  return posixCloexec
}

export function markNonStdioCloexec(): void {
  if (process.platform === "win32") return
  const ops = loadCloexec()
  if (!ops) {
    throw new ChildSandboxError(
      "Fail-closed: unable to load POSIX ioctl/fcntl to enforce FD_CLOEXEC on non-stdio descriptors before child spawn",
    )
  }
  const fdDir = process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd"
  let entries: string[]
  try {
    entries = readdirSync(fdDir)
  } catch (cause) {
    throw new ChildSandboxError(`Fail-closed: unable to inspect open descriptors in ${fdDir}`, { cause })
  }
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
  }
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

export function wrapChildCommand(
  program: string,
  args: ReadonlyArray<string>,
  policy: Policy,
  options?: { readonly platform?: NodeJS.Platform; readonly sandboxExecutable?: string },
): { readonly command: string; readonly args: string[] } {
  markNonStdioCloexec()
  const platform = options?.platform ?? process.platform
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
