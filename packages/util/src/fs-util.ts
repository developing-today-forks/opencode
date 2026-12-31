import path, { dirname, isAbsolute, join, parse, type PlatformPath } from "path"
import { realpathSync } from "fs"
import { lookup } from "mime-types"
import { randomBytes } from "crypto"
import { Cause, Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { Glob } from "./glob.js"
import { makeGlobalNode } from "./effect/app-node.js"
import { filesystem } from "./effect/app-node-platform.js"
import { sameDirectory } from "./path.js"

export namespace FSUtil {
  export class FileSystemError extends Schema.TaggedError<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    override get message() {
      const detail = this.cause instanceof Error ? this.cause.message : this.cause && String(this.cause)
      return `Filesystem operation failed: ${this.method}${detail ? `: ${detail}` : ""}`
    }
  }

  export type Error = PlatformError | FileSystemError

  export interface WriteAtomicOptions {
    /** Mode policy for the replaced file (design #1345 rule 4). Default "preserve". */
    readonly modePolicy?: "preserve" | "owner-capped"
    /** Mode for a newly created file under "preserve". Default 0o600. Ignored under
     * "owner-capped", whose fresh mode is always 0o600. */
    readonly freshMode?: number
    /** Carry the existing file's uid/gid onto the temp file before the rename
     * (design #1345 rule 7, the uninstall writer's chown-before-rename). Default false. */
    readonly preserveOwnership?: boolean
  }

  export interface UpOptions {
    readonly targets: string[]
    readonly start: string
    readonly stop?: string
    readonly mode?: "all" | "first"
    /** Only match regular files or directories (following symlinks). By default any existing path matches. */
    readonly type?: "file" | "directory"
  }

  export interface Interface extends FileSystem.FileSystem {
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly isFile: (path: string) => Effect.Effect<boolean>
    readonly existsSafe: (path: string) => Effect.Effect<boolean>
    readonly readFileStringSafe: (path: string) => Effect.Effect<string | undefined, Error>
    readonly readJson: (path: string) => Effect.Effect<unknown, Error>
    readonly writeJson: (path: string, data: unknown, mode?: number) => Effect.Effect<void, Error>
    readonly ensureDir: (path: string) => Effect.Effect<void, Error>
    readonly writeWithDirs: (path: string, content: string | Uint8Array, mode?: number) => Effect.Effect<void, Error>
    readonly writeAtomic: (
      path: string,
      content: string | Uint8Array,
      options?: WriteAtomicOptions,
    ) => Effect.Effect<void, Error>
    readonly writeJsonAtomic: (path: string, data: unknown, options?: WriteAtomicOptions) => Effect.Effect<void, Error>
    readonly resolve: (path: string) => Effect.Effect<string>
    readonly findUp: (target: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly up: (options: UpOptions) => Effect.Effect<string[], Error>
    readonly globUp: (pattern: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly scan: (pattern: string, options?: Glob.Options) => Effect.Effect<string[], Error>
    readonly globMatch: (pattern: string, filepath: string) => boolean
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/FSUtil") {}

  // Exported so simulation can wrap this layer and override the methods that
  // bypass the injected FileSystem (scan, globUp).
  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const existsSafe = Effect.fn("FileSystem.existsSafe")(function* (path: string) {
        return yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
      })

      const readFileStringSafe = Effect.fn("FileSystem.readFileStringSafe")(function* (path: string) {
        return yield* fs.readFileString(path).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound" || isAccessDenied(error),
            () => Effect.undefined,
          ),
        )
      })

      const isDir = Effect.fn("FileSystem.isDir")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "Directory"
      })

      const isFile = Effect.fn("FileSystem.isFile")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "File"
      })

      const resolve = Effect.fnUntraced(function* (input: string) {
        const resolved = path.resolve(windowsPath(input))
        // Sandboxes deny reads outside granted paths; canonicalize what we can see.
        return yield* fs.realPath(resolved).pipe(
          Effect.map((real) =>
            process.platform === "win32" && real.toLowerCase() === resolved.toLowerCase() ? resolved : real,
          ),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound" || isAccessDenied(error),
            () => Effect.succeed(resolved),
          ),
          Effect.orDie,
        )
      })

      const readJson = Effect.fn("FileSystem.readJson")(function* (path: string) {
        const text = yield* fs.readFileString(path)
        return yield* Effect.try({
          try: () => JSON.parse(text),
          catch: (cause) => new FileSystemError({ method: "readJson", cause }),
        })
      })

      const writeJson = Effect.fn("FileSystem.writeJson")(function* (path: string, data: unknown, mode?: number) {
        const content = JSON.stringify(data, null, 2)
        yield* fs.writeFileString(path, content)
        if (mode) yield* fs.chmod(path, mode)
      })

      const ensureDir = Effect.fn("FileSystem.ensureDir")(function* (path: string) {
        yield* fs.makeDirectory(path, { recursive: true }).pipe(
          // Bun on Windows can throw EEXIST here despite recursive mode (oven-sh/bun#21901),
          // and CreateDirectoryW returns ERROR_ACCESS_DENIED (EPERM) on existing volume roots.
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists" || isAccessDenied(error),
            (error) => isDir(path).pipe(Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(error)))),
          ),
        )
      })

      const writeWithDirs = Effect.fn("FileSystem.writeWithDirs")(function* (
        path: string,
        content: string | Uint8Array,
        mode?: number,
      ) {
        const write = typeof content === "string" ? fs.writeFileString(path, content) : fs.writeFile(path, content)

        yield* write.pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () =>
              Effect.gen(function* () {
                yield* ensureDir(dirname(path))
                yield* write
              }),
          ),
        )
        if (mode) yield* fs.chmod(path, mode)
      })

      // Design #1345 (phase 1, #1346): the shared atomic-replace contract.
      // Replace, never truncate: content lands in a temp file beside the
      // resolved target and is renamed over it, so no partial file is ever
      // observed and a symlinked target's link survives.
      const renameRetryDelays = [10, 25, 50, 100]
      const transientRenameTags = new Set(["PermissionDenied", "Busy"])

      const isTransientRenameError = (error: PlatformError) => {
        const reason = error.reason as { _tag?: string; cause?: unknown }
        const code = (reason.cause as NodeJS.ErrnoException | undefined)?.code
        if (code === "EPERM" || code === "EACCES" || code === "EBUSY") return true
        // Node/Bun platform layers normalise EPERM/EACCES to PermissionDenied
        // and EBUSY to Busy when no raw errno survives on the cause.
        return reason._tag !== undefined && transientRenameTags.has(reason._tag)
      }

      const renameWithRetry = (from: string, to: string, attempt = 0): Effect.Effect<void, PlatformError> =>
        fs.rename(from, to).pipe(
          Effect.catch((error: PlatformError) => {
            const delay = renameRetryDelays[attempt]
            if (delay === undefined || !isTransientRenameError(error)) return Effect.fail(error)
            return Effect.sleep(delay).pipe(Effect.flatMap(() => renameWithRetry(from, to, attempt + 1)))
          }),
        )

      // #2329: replacing a read-only target — Windows refuses rename
      // over a read-only destination — temporarily adds the owner-write
      // bit to the OLD file. That chmod and the rename are one
      // failure-safe operation: the sequence runs inside
      // uninterruptibleMask with only the rename interruptible, so on
      // typed failure AND on interruption the original mode is restored
      // by code that cannot itself be interrupted away. A failed
      // restore is never ignored (the defect in PR #2327's
      // Effect.onError + Effect.ignore version): its cause is combined
      // with the primary failure, so a target left writable is
      // surfaced, never silent. On success no restore is needed — the
      // replacement already carries the final mode. The guard applies
      // on every platform, not just win32: POSIX rename does not need
      // the bit, but one sequence everywhere keeps the guarantee (and
      // its failure-injection tests) identical on every platform.
      const replaceReadonlyTarget = (
        temp: string,
        target: string,
        readonlyMode: number,
      ): Effect.Effect<void, PlatformError> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* fs.chmod(target, readonlyMode | 0o200)
            const exit = yield* Effect.exit(restore(renameWithRetry(temp, target)))
            if (exit._tag === "Success") return
            const restoreExit = yield* Effect.exit(fs.chmod(target, readonlyMode))
            if (restoreExit._tag === "Success") return yield* exit
            return yield* Effect.failCause(Cause.combine(exit.cause, restoreExit.cause))
          }),
        )

      const writeAtomic = Effect.fn("FileSystem.writeAtomic")(function* (
        path: string,
        content: string | Uint8Array,
        options?: WriteAtomicOptions,
      ) {
        // Symlinks are walked from the path as given, not from resolve():
        // resolve()'s realpath collapses a destination's `..` lexically,
        // which selects the wrong file when a component before the `..`
        // is itself a symlink, and a dangling link falls back to the
        // link's own path, where a rename would replace the link instead
        // of creating its referent.
        // The input path is rejected when a `..` in it traverses a
        // symlinked component: resolve() collapses that `..` lexically
        // before realpath runs, selecting a different file than
        // filesystem semantics dictate.
        // An absolute path's segments start after its root: the root is
        // the walk's initial prefix, and re-joining its components (a
        // Windows drive or UNC share) would check every component under
        // a doubled root (PR #1355 Codex).
        const inputRoot = isAbsolute(path) ? parse(path).root : ""
        const inputSegments = (inputRoot === "" ? path : path.slice(inputRoot.length))
          .split(/[\\/]/)
          .filter((segment) => segment !== "" && segment !== ".")
        // Relative inputs are anchored at the absolute CWD, not ".": a
        // leading `..` must pop a real directory, and dirname(".") would
        // stay "." forever, checking later components under the CWD
        // instead of where the traversal actually lands (PR #1355 Codex).
        // The absolute root comes from the platform's own parse, so a
        // Windows drive or UNC root is preserved instead of collapsing
        // to "/" and checking components under a nonexistent root
        // (PR #1355 Codex).
        let inputPrefix = inputRoot === "" ? process.cwd() : inputRoot
        let inputUnsafe = false
        for (let index = 0; index < inputSegments.length && !inputUnsafe; index++) {
          // A `..` applies to the prefix built so far (popping its last
          // component) rather than being skipped: skipping it would check
          // every later component at the wrong path and let a symlinked
          // component hide behind an ordinary `..` (PR #1355 Codex).
          if (inputSegments[index] === "..") {
            inputPrefix = dirname(inputPrefix)
            continue
          }
          inputPrefix = join(inputPrefix, inputSegments[index])
          if (inputSegments.slice(index + 1).includes(".."))
            inputUnsafe = (yield* fs.readLink(inputPrefix).pipe(Effect.orElseSucceed(() => undefined))) !== undefined
        }
        if (inputUnsafe)
          return yield* Effect.fail(
            new FileSystemError({
              method: "writeAtomic",
              cause: new Error(`Path traverses a symbolic link: ${path}`),
            }),
          )
        let target = yield* resolve(path)
        if ((yield* fs.readLink(path).pipe(Effect.orElseSucceed(() => undefined))) !== undefined) {
          let hopTarget: string = path
          for (let hop = 0; hop < 8; hop++) {
            const link = yield* fs.readLink(hopTarget).pipe(Effect.orElseSucceed(() => undefined))
            if (link === undefined) break
            // A relative destination is interpreted against the link's
            // canonical parent, not the path it was reached through: the
            // parent itself may be a symlink.
            const parent = yield* resolve(dirname(hopTarget))
            // A `..` in the destination applies through the filesystem,
            // not lexically: when a component before a `..` is a symlink,
            // the traversal belongs to that link's target directory.
            // Such destinations cannot be resolved safely here, so
            // reject them rather than write to a guessed referent.
            const linkRoot = isAbsolute(link) ? parse(link).root : ""
            const segments = (linkRoot === "" ? link : link.slice(linkRoot.length))
              .split(/[\\/]/)
              .filter((segment) => segment !== "" && segment !== ".")
            let prefix = linkRoot === "" ? parent : linkRoot
            let unsafe = false
            for (let index = 0; index < segments.length && !unsafe; index++) {
              // As in the input walk above, a `..` pops the prefix rather
              // than being skipped, so later components are checked at
              // their true filesystem path.
              if (segments[index] === "..") {
                prefix = dirname(prefix)
                continue
              }
              prefix = join(prefix, segments[index])
              if (segments.slice(index + 1).includes(".."))
                unsafe = (yield* fs.readLink(prefix).pipe(Effect.orElseSucceed(() => undefined))) !== undefined
            }
            if (unsafe)
              return yield* Effect.fail(
                new FileSystemError({
                  method: "writeAtomic",
                  cause: new Error(`Symbolic link destination cannot be resolved safely: ${link}`),
                }),
              )
            hopTarget = isAbsolute(link) ? link : join(parent, link)
          }
          // A chain longer than the walk (or a loop) leaves the target
          // still a link: fail rather than rename over it and destroy it.
          if ((yield* fs.readLink(hopTarget).pipe(Effect.orElseSucceed(() => undefined))) !== undefined)
            return yield* Effect.fail(
              new FileSystemError({
                method: "writeAtomic",
                cause: new Error(`Too many levels of symbolic links: ${path}`),
              }),
            )
          target = yield* resolve(hopTarget)
        }
        yield* ensureDir(dirname(target))
        // One stat carries the existing mode (and ownership, when preserving):
        // the temp file renamed over the target must take both.
        const info = yield* fs.stat(target).pipe(Effect.orElseSucceed(() => undefined))
        const existingMode = info === undefined ? undefined : info.mode & 0o7777
        const mode =
          options?.modePolicy === "owner-capped"
            ? existingMode === undefined
              ? 0o600
              : existingMode & 0o600
            : (existingMode ?? options?.freshMode ?? 0o600)
        // The temp is private and unique: a short pid + random basename in
        // the target's directory (its length never depends on the target's
        // name, so a near-limit basename still fits), created exclusively
        // (wx) at 0o600, so concurrent writers cannot consume each other's
        // rename source and secret-bearing content is never briefly
        // world-readable. Cleanup removes only a temp this invocation
        // actually created — a wx collision leaves the other writer's
        // file untouched.
        const temp = join(dirname(target), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`)
        let created = false
        const write = Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* fs.open(temp, { flag: "wx", mode: 0o600 })
              created = true
              yield* handle.writeAll(typeof content === "string" ? new TextEncoder().encode(content) : content)
            }),
          )
          if (options?.preserveOwnership && info !== undefined) {
            const uid = Option.getOrUndefined(info.uid)
            const gid = Option.getOrUndefined(info.gid)
            if (uid !== undefined && gid !== undefined) yield* fs.chown(temp, uid, gid)
          }
          // The final mode is applied unconditionally, and after ownership:
          // the creation mode is still cut by the process umask, and chown
          // clears setuid/setgid bits, so only a last chmod makes the
          // computed mode the file's actual mode.
          yield* fs.chmod(temp, mode)
          // An existing target without the owner-write bit is read-only:
          // route the replacement through the failure-safe guard above
          // (#2329) instead of a bare rename.
          const readonlyMode = existingMode !== undefined && (existingMode & 0o200) === 0 ? existingMode : undefined
          if (readonlyMode === undefined) yield* renameWithRetry(temp, target)
          else yield* replaceReadonlyTarget(temp, target, readonlyMode)
          created = false
        })
        yield* write.pipe(
          // onExit, not onError: an interrupted write must not leak its
          // temp file either (#2329 — the same finalizer gap as the
          // read-only restore, one level out).
          Effect.onExit(() => (created ? fs.remove(temp, { force: true }).pipe(Effect.ignore) : Effect.void)),
        )
      })

      const writeJsonAtomic = Effect.fn("FileSystem.writeJsonAtomic")(function* (
        path: string,
        data: unknown,
        options?: WriteAtomicOptions,
      ) {
        yield* writeAtomic(path, JSON.stringify(data, null, 2), options)
      })

      const scan = Effect.fn("FileSystem.scan")(function* (pattern: string, options?: Glob.Options) {
        return yield* Effect.tryPromise({
          try: () => Glob.scan(pattern, options),
          catch: (cause) => new FileSystemError({ method: "glob", cause }),
        })
      })

      const up = Effect.fn("FileSystem.up")(function* (options: UpOptions) {
        const result: string[] = []
        let current = options.start
        while (true) {
          for (const target of options.targets) {
            const search = join(current, target)
            const found =
              options.type === "file"
                ? yield* isFile(search)
                : options.type === "directory"
                  ? yield* isDir(search)
                  : yield* fs.exists(search)
            if (found) {
              result.push(search)
              if (options.mode === "first") return result
            }
          }
          if (options.stop && sameDirectory(options.stop, current)) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const findUp = Effect.fn("FileSystem.findUp")((target: string, start: string, stop?: string) =>
        up({ targets: [target], start, stop }),
      )

      const globUp = Effect.fn("FileSystem.globUp")(function* (pattern: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const matches = yield* scan(pattern, { cwd: current, absolute: true, include: "file", dot: true }).pipe(
            Effect.orElseSucceed(() => [] as string[]),
          )
          result.push(...matches)
          if (stop && sameDirectory(stop, current)) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      return Service.of({
        ...fs,
        existsSafe,
        readFileStringSafe,
        isDir,
        isFile,
        resolve,
        readJson,
        writeJson,
        ensureDir,
        writeWithDirs,
        writeAtomic,
        writeJsonAtomic,
        findUp,
        up,
        globUp,
        scan,
        globMatch: Glob.match,
      })
    }),
  )

  export const node = makeGlobalNode({ service: Service, layer: layer, deps: [filesystem] })

  /** Permission denial, including macOS sandbox and privacy denials that surface as Unknown with an EPERM cause. */
  export function isAccessDenied(error: PlatformError) {
    if (error.reason._tag === "PermissionDenied") return true
    const cause = error.reason.cause
    return (
      error.reason._tag === "Unknown" && cause instanceof globalThis.Error && "code" in cause && cause.code === "EPERM"
    )
  }

  // Pure helpers that don't need Effect (path manipulation, sync operations)
  export function mimeType(p: string): string {
    return lookup(p) || "application/octet-stream"
  }

  export function normalizePath(p: string): string {
    if (process.platform !== "win32") return p
    const resolved = path.resolve(windowsPath(p))
    try {
      return realpathSync.native(resolved)
    } catch {
      return resolved
    }
  }

  export function resolve(p: string): string {
    const resolved = path.resolve(windowsPath(p))
    try {
      return normalizePath(realpathSync(resolved))
    } catch (e: any) {
      if (["ENOENT", "ENOTDIR", "EPERM", "EACCES"].includes(e?.code)) return normalizePath(resolved)
      throw e
    }
  }

  export function windowsPath(p: string): string {
    if (process.platform !== "win32") return p
    return p
      .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
  }

  /**
   * Expand a leading `~`, `~/` and, for Windows homes, `~\` to `home`. Anything else, including `~user`, is returned unchanged.
   * Uses the path rules of `home` (falling back to the host platform) so a Windows home stays `\`-separated on POSIX
   * and a POSIX home keeps literal `~\` names intact.
   */
  export function expandHome(input: string, home: string) {
    if (input === "~") return home
    const rules = path.posix.isAbsolute(home) ? path.posix : path.win32.isAbsolute(home) ? path.win32 : path
    if (!input.startsWith("~/") && !(rules.sep === "\\" && input.startsWith("~\\"))) return input
    return rules.join(home, input.slice(2))
  }

  export const ignoredDirectories = ["node_modules", ".git", ".venv", "venv", "__pycache__"]

  export const ignoreGlobs = [...ignoredDirectories, `**/{${ignoredDirectories.join(",")}}/**`]

  export function overlaps(a: string, b: string) {
    return contains(a, b) || contains(b, a)
  }

  export function contains(parent: string, child: string, platform: PlatformPath = path) {
    const result = platform.relative(parent, child)
    return result === "" || (!platform.isAbsolute(result) && result !== ".." && !result.startsWith(`..${platform.sep}`))
  }
}
