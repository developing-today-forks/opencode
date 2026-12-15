export * as RepoSearchSource from "./source.js"

import { isUtf8 } from "node:buffer"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { collectStream } from "@opencode/util/process"

export interface Entry {
  /** Root-relative and `/`-separated. */
  readonly path: string
  readonly size: number
  readonly mtime: number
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
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
])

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

const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"])

/** Path policy for secrets and generated artifacts; content checks reject binary and invalid UTF-8 separately. */
export const eligiblePath = (relative: string) => {
  const segments = relative.toLowerCase().split("/")
  const name = segments.at(-1) ?? ""
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false
  if (segments.slice(0, -1).some((segment) => EXCLUDED_DIRECTORIES.has(segment))) return false
  if (EXCLUDED_NAMES.has(name)) return false
  if ((name === ".env" || name.startsWith(".env.")) && !ENV_TEMPLATES.has(name)) return false
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(name)) return false
  if (name.endsWith(".min.js") || name.endsWith(".min.css")) return false
  const dot = name.lastIndexOf(".")
  return dot <= 0 || !EXCLUDED_EXTENSIONS.has(name.slice(dot + 1))
}

// Hidden files are code too; .git internals are not. Ignore files apply even outside a Git checkout.
const RG_ARGS = ["--files", "--null", "--hidden", "--no-require-git", "--no-config", "--glob", "!.git"]
const READ_BYTES = 64 * 1024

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
      const handle = yield* spawner
        .spawn(ChildProcess.make(rg, RG_ARGS, { cwd: root, extendEnv: true, stdin: "ignore" }))
        .pipe(Effect.mapError(scanError))
      const stderr = yield* collectStream(handle.stderr, 4096).pipe(
        Effect.map((output) => output.buffer.toString("utf8").trim()),
        Effect.orElseSucceed(() => ""),
        Effect.forkScoped,
      )
      const finish = Effect.gen(function* () {
        const code = yield* handle.exitCode.pipe(Effect.mapError(scanError))
        // 1 means no files; 2 means some directory or ignore file could not be read.
        if (code === 0 || code === 1) return
        return yield* new ScanError({ message: `ripgrep exited ${code}: ${yield* Fiber.join(stderr)}` })
      })
      return handle.stdout.pipe(
        Stream.mapError(scanError),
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
          { onHalt: (carry) => (carry.length > 0 ? [carry] : []) },
        ),
        Stream.mapEffect((bytes) => entry(root, bytes)),
        Stream.filter((value): value is Entry => value !== undefined),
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
    if (!eligiblePath(relative)) return undefined
    const stat = yield* Effect.tryPromise({
      try: () =>
        fs.lstat(path.join(root, relative)).then(
          (value) => value,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined
            throw error
          },
        ),
      catch: (cause) => new ScanError({ message: `cannot inspect ${relative}: ${String(cause)}` }),
    })
    if (!stat?.isFile()) return undefined
    return { path: relative, size: stat.size, mtime: stat.mtimeMs } satisfies Entry
  })

async function* readFile(root: string, relative: string) {
  const absolute = path.join(root, relative)
  if (!eligiblePath(relative)) throw new Error("path is not eligible")
  const parent = await fs.realpath(path.dirname(absolute))
  if (parent !== root && !parent.startsWith(root + path.sep)) throw new Error("path escapes the root")
  // No-follow plus non-blocking: a swapped-in symlink fails, and a swapped-in FIFO cannot block the scan.
  const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file")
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
