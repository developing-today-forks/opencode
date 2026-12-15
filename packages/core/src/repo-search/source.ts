export * as RepoSearchSource from "./source.js"

import { isUtf8 } from "node:buffer"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { collectStream } from "@opencode/util/process"

export interface Entry {
  /** Root-relative and `/`-separated. */
  readonly path: string
  readonly size: number
  readonly mtime: number
  /**
   * Opaque object identity and change token, such as device, inode and change time. With equal size and
   * mtime, a different token still means the file changed (an atomic replacement can keep both).
   */
  readonly change?: string
}

export class ScanError extends Schema.TaggedError<ScanError>()("RepoSearchSource.ScanError", {
  message: Schema.String,
}) {}

export class ReadError extends Schema.TaggedError<ReadError>()("RepoSearchSource.ReadError", {
  path: Schema.String,
  message: Schema.String,
}) {}

/**
 * One searchable root. The checked environment integration supplies its own source; `local` is the
 * host filesystem implementation.
 */
export interface Source {
  /** The root's identity is its environment and canonical path, never a shared project or main checkout. */
  readonly environment: string
  readonly root: string
  /** Uncapped. It ends successfully only after a complete traversal; a failure means the inventory is partial. */
  readonly inventory: Stream.Stream<Entry, ScanError>
  /** The current bytes of an inventoried path. */
  readonly read: (path: string) => Stream.Stream<Uint8Array, ReadError>
}

/** Only `missing` is proof of deletion; a permission or transient error is `unknown`. */
export type RootState = "present" | "missing" | "unknown"

const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".jj",
  "node_modules",
  "bower_components",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".direnv",
  ".cache",
  ".turbo",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".gradle",
  ".terraform",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
])

/** Credential directories: refused anywhere in a path, including as or inside a selected root. */
const CREDENTIAL_DIRECTORIES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".gcloud",
  ".password-store",
  ".terraform.d",
])

/** Credential trees named by consecutive path segments, such as the GitHub CLI's `.config/gh`. */
const CREDENTIAL_TREES = [
  [".config", "gh"],
  [".config", "hub"],
  [".config", "gcloud"],
  [".config", "op"],
  [".config", "doctl"],
  [".local", "share", "keyrings"],
]

const EXCLUDED_NAMES = new Set([
  // Credentials.
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  "credentials",
  "credentials.json",
  "auth.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "terraform.tfstate",
  "terraform.tfstate.backup",
  // Generated dependency state.
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
  "flake.lock",
  ".ds_store",
])

const EXCLUDED_EXTENSIONS = new Set([
  // Keys, certificates and secret variables.
  "env",
  "pem",
  "key",
  "p12",
  "pfx",
  "jks",
  "keystore",
  "kdbx",
  "gpg",
  "asc",
  "crt",
  "cer",
  "der",
  "tfvars",
  // Binaries, archives, media, databases and model weights.
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "bmp",
  "tif",
  "tiff",
  "svg",
  "pdf",
  "zip",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "zst",
  "7z",
  "rar",
  "tar",
  "jar",
  "war",
  "class",
  "o",
  "a",
  "so",
  "dylib",
  "dll",
  "exe",
  "bin",
  "wasm",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp3",
  "mp4",
  "mov",
  "avi",
  "wav",
  "flac",
  "ogg",
  "webm",
  "sqlite",
  "sqlite3",
  "db",
  "onnx",
  "pt",
  "safetensors",
  "parquet",
  "pyc",
  "log",
  "map",
])

/** Explicit example files such as `.env.example` or `app.env.sample` stay searchable. */
const ENV_TEMPLATES = new Set(["example", "sample", "template"])

/**
 * Environment files hold secrets: `.env`, `.env.local`, `app.env.production` and `prod.env`. Only an explicit
 * template suffix is safe. A code file such as `env.ts` is not an environment file.
 */
const environmentFile = (name: string) => {
  const parts = name.split(".")
  const at = parts.indexOf("env")
  // No `env` part, or a name that merely starts with it (`env.ts`).
  if (at < 1) return false
  return at === parts.length - 1 || !ENV_TEMPLATES.has(parts.at(-1)!)
}

/** Whether lower-cased segments name or enter a credential directory or tree. */
const credentialSegments = (segments: ReadonlyArray<string>) =>
  segments.some((segment) => CREDENTIAL_DIRECTORIES.has(segment)) ||
  CREDENTIAL_TREES.some((tree) =>
    segments.some((_, at) => tree.every((segment, offset) => segments[at + offset] === segment)),
  )

/**
 * The one credential path rule for roots and files: an absolute path is refused when it is, or is inside, a known
 * credential directory or tree. Repository search reuses it for selected roots and for every file's full path, so
 * selecting a credential directory, or a parent of one, never ingests it.
 */
export const credentialPath = (absolute: string, rules: path.PlatformPath = path) =>
  credentialSegments(
    rules
      .resolve(absolute)
      .toLowerCase()
      .split(rules.sep)
      .filter((segment) => segment !== ""),
  )

/**
 * Path policy for secrets and generated artifacts, relative to a root; content checks reject binary and invalid
 * UTF-8 separately. Filename rules cannot find secrets written into ordinary source code; indexed text stays local.
 */
export const eligiblePath = (relative: string) => {
  const segments = relative.toLowerCase().split("/")
  const name = segments.at(-1) ?? ""
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false
  if (segments.slice(0, -1).some((segment) => EXCLUDED_DIRECTORIES.has(segment))) return false
  if (credentialSegments(segments.slice(0, -1))) return false
  if (EXCLUDED_NAMES.has(name)) return false
  if (environmentFile(name)) return false
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(name)) return false
  if (name.endsWith(".min.js") || name.endsWith(".min.css")) return false
  const dot = name.lastIndexOf(".")
  return dot <= 0 || !EXCLUDED_EXTENSIONS.has(name.slice(dot + 1))
}

// Hidden files are code too; .git internals are not. Ignore files apply even outside a Git checkout.
const RG_ARGS = ["--files", "--null", "--hidden", "--no-require-git", "--no-config", "--glob", "!.git"]
const READ_BYTES = 64 * 1024
/** Conservative per-upstream-pull no-progress bound (never a total-scan or downstream-hashing deadline). */
export const INVENTORY_PULL_TIMEOUT = "30 seconds"

/** The host filesystem: an rg inventory honoring ignore files, and no-follow reads confined to the canonical root. */
export const local = Effect.fn("RepoSearchSource.local")(function* (input: {
  readonly root: string
  /** The ripgrep executable. */
  readonly rg: string
  readonly spawner: ChildProcessSpawner["Service"]
  readonly environment?: string
}) {
  const root = yield* Effect.tryPromise({
    try: () => fs.realpath(input.root),
    catch: (cause) => new ScanError({ message: `cannot resolve ${input.root}: ${String(cause)}` }),
  })
  return {
    environment: input.environment ?? "local",
    root,
    inventory: inventory(root, input.rg, input.spawner),
    read: (relative) =>
      Stream.fromAsyncIterable(
        readFile(root, relative),
        (cause) => new ReadError({ path: relative, message: cause instanceof Error ? cause.message : String(cause) }),
      ),
  } satisfies Source
})

export const rootState = (root: string) =>
  Effect.promise(() =>
    fs.lstat(root).then(
      (stat): RootState => (stat.isDirectory() ? "present" : "missing"),
      (error: NodeJS.ErrnoException): RootState =>
        error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : "unknown",
    ),
  )

const inventory = (root: string, rg: string, spawner: ChildProcessSpawner["Service"]) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const scanError = (cause: unknown) => new ScanError({ message: `ripgrep inventory failed: ${String(cause)}` })
      // Keep draining finite inventories after exit so slow indexing cannot truncate paths under the default
      // post-exit deadline. A PATH wrapper may leave inherited pipes open; no-progress bounds below fail closed.
      const handle = yield* spawner
        .spawn(ChildProcess.make(rg, RG_ARGS, { cwd: root, extendEnv: true, stdin: "ignore" }))
        .pipe(Effect.provideService(CrossSpawnSpawner.PostExitDrainMs, false), Effect.mapError(scanError))
      const stderr = yield* collectStream(handle.stderr, 4096).pipe(
        Effect.map((output) => output.buffer.toString("utf8").trim()),
        Effect.orElseSucceed(() => ""),
        Effect.forkScoped,
      )
      let trailing = false
      const finish = Effect.gen(function* () {
        const code = yield* handle.exitCode.pipe(
          Effect.mapError(scanError),
          Effect.timeoutOrElse({
            duration: INVENTORY_PULL_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new ScanError({
                  message: `ripgrep inventory stalled waiting for exit after ${INVENTORY_PULL_TIMEOUT}`,
                }),
              ),
          }),
        )
        // 1 means no files; 2 means some directory or ignore file could not be read.
        if (code !== 0 && code !== 1)
          return yield* new ScanError({ message: `ripgrep exited ${code}: ${yield* Fiber.join(stderr)}` })
        if (trailing) return yield* new ScanError({ message: "ripgrep inventory ended with an incomplete path" })
      })
      // Time only a demanded pull. Stream.timeoutOrElse prefetches and can charge downstream hashing time
      // against a pending next read, truncating an otherwise healthy inventory.
      return Stream.transformPull(handle.stdout.pipe(Stream.mapError(scanError)), (pull) =>
        Effect.succeed(
          pull.pipe(
            Effect.timeoutOrElse({
              duration: INVENTORY_PULL_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new ScanError({
                    message: `ripgrep inventory stalled without output for ${INVENTORY_PULL_TIMEOUT}`,
                  }),
                ),
            }),
          ),
        ),
      ).pipe(
        Stream.mapAccum(
          () => new Uint8Array(0),
          (carry, piece) => {
            const joined = new Uint8Array(carry.length + piece.length)
            joined.set(carry)
            joined.set(piece, carry.length)
            const end = joined.lastIndexOf(0)
            if (end < 0) return [joined, []]
            return [joined.slice(end + 1), splitNul(joined.subarray(0, end))]
          },
          {
            onHalt: (carry) => {
              // Every complete `--null` record ends with NUL; trailing bytes mean the stream was truncated.
              if (carry.length > 0) trailing = true
              return []
            },
          },
        ),
        Stream.mapEffect((bytes) => entry(root, bytes)),
        Stream.filter((value) => value !== undefined),
        Stream.concat(Stream.drain(Stream.fromEffect(finish))),
      )
    }),
  )

const splitNul = (bytes: Uint8Array) => {
  const parts: Uint8Array[] = []
  let start = 0
  for (let index = bytes.indexOf(0); index >= 0; index = bytes.indexOf(0, start)) {
    parts.push(bytes.subarray(start, index))
    start = index + 1
  }
  parts.push(bytes.subarray(start))
  return parts
}

const entry = (root: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    // A name that is not UTF-8 cannot be addressed by a text path.
    if (!isUtf8(bytes)) return undefined
    const relative = Buffer.from(bytes).toString("utf8").replace(/^\.\//, "").replaceAll(path.sep, "/")
    if (!eligiblePath(relative) || credentialPath(path.join(root, relative))) return undefined
    const stat = yield* Effect.tryPromise({
      try: () =>
        fs.lstat(path.join(root, relative), { bigint: true }).then(
          (value) => value,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined
            throw error
          },
        ),
      catch: (cause) => new ScanError({ message: `cannot inspect ${relative}: ${String(cause)}` }),
    })
    if (!stat?.isFile()) return undefined
    return {
      path: relative,
      size: Number(stat.size),
      mtime: Number(stat.mtimeNs) / 1e6,
      change: `${stat.dev}:${stat.ino}:${stat.ctimeNs}`,
    } satisfies Entry
  })

async function* readFile(root: string, relative: string) {
  const handle = await openContained(root, relative)
  try {
    for (;;) {
      const buffer = new Uint8Array(READ_BYTES)
      const read = await handle.read(buffer, 0, READ_BYTES, null)
      if (read.bytesRead === 0) return
      yield buffer.subarray(0, read.bytesRead)
    }
  } finally {
    await handle.close()
  }
}

/** Test-only pauses around the open, so a path swap can be placed deterministically inside the race window. */
export interface Interpose {
  readonly beforeOpen?: () => Promise<void>
  readonly afterOpen?: () => Promise<void>
}

/**
 * Opens a root-relative regular file only if the whole path is canonical inside the root, before and after
 * the open, and the path still names the opened object. A parent swapped for a symlink and back while
 * opening is refused before any byte is read, as in Environment's checked local read.
 */
export const openContained = async (root: string, relative: string, interpose?: Interpose) => {
  if (!eligiblePath(relative) || credentialPath(path.join(root, relative))) throw new Error("path is not eligible")
  const absolute = path.join(root, relative)
  if (!contains(root, absolute)) throw new Error("path escapes the root")
  await requireCanonical(absolute)
  await interpose?.beforeOpen?.()
  // No-follow plus non-blocking: a final symlink fails, and a swapped-in FIFO cannot block the scan.
  const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    await interpose?.afterOpen?.()
    const opened = await handle.stat()
    if (!opened.isFile()) throw new Error("not a regular file")
    await requireCanonical(absolute)
    const named = await fs.lstat(absolute)
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new Error("file was replaced while opening")
    return handle
  } catch (cause) {
    await handle.close()
    throw cause
  }
}

/** Whether `candidate` is strictly inside `root` under the given platform's path rules. */
export const contains = (root: string, candidate: string, rules: path.PlatformPath = path) => {
  const relative = rules.relative(root, candidate)
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${rules.sep}`) && !rules.isAbsolute(relative)
}

// The root is canonical, so a contained path that canonicalizes to itself has no symlink component.
const requireCanonical = async (absolute: string) => {
  if ((await fs.realpath(absolute)) !== absolute) throw new Error("path is not canonical inside the root")
}
