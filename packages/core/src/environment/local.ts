import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Driver } from "./driver.js"
import { Failed, MAX_WHOLE_FILE_BYTES, NotFound, paginate, WrongKind, type FileInfo, type Files, type FileType } from "./files.js"

const STREAM_CHUNK_BYTES = 64 * 1024

/**
 * The host filesystem binding. Deliberately raw node:fs rather than effect's
 * FileSystem service or FSUtil: the contract needs lstat semantics (stat
 * reports "symlink"), and effect's node FileSystem stat always follows
 * symlinks. Nothing above the environment seam touches node:fs.
 */
export const makeLocalDriver = (spawner: ChildProcessSpawner["Service"]): Driver => {
  const overrides: Files = {
    read: (value, range) =>
      Effect.gen(function* () {
        const info = yield* stat(value, true)
        if (info.type !== "file") return yield* new WrongKind({ path: value, actual: info.type })
        if (range === undefined) {
          if (info.size > MAX_WHOLE_FILE_BYTES) {
            return yield* new Failed({ path: value, cause: wholeFileTooLarge(value, info.size) })
          }
          const bytes = yield* attempt(
            value,
            async () => {
              const handle = await fs.open(value, "r")
              try {
                const chunks: Array<Uint8Array> = []
                let total = 0
                for (;;) {
                  const buffer = new Uint8Array(READ_CHUNK_BYTES)
                  const result = await handle.read(buffer, 0, buffer.length, null)
                  if (result.bytesRead === 0) break
                  total += result.bytesRead
                  if (total > MAX_WHOLE_FILE_BYTES) throw wholeFileTooLarge(value, total)
                  chunks.push(buffer.subarray(0, result.bytesRead))
                }
                const bytes = new Uint8Array(total)
                let offset = 0
                for (const chunk of chunks) {
                  bytes.set(chunk, offset)
                  offset += chunk.byteLength
                }
                return bytes
              } finally {
                await handle.close()
              }
            },
            true,
          )
          return { info, bytes }
        }
        if (range.length === 0) return { info, bytes: new Uint8Array(0) }
        const bytes = yield* attempt(
          value,
          async () => {
            const handle = await fs.open(value, "r")
            try {
              return await readRange(handle, range.offset, range.length)
            } finally {
              await handle.close()
            }
          },
          true,
        )
        return { info, bytes }
      }),
    stat: (value) => stat(value, false),
    list: (value) =>
      Effect.gen(function* () {
        const info = yield* stat(value, true)
        if (info.type !== "directory") return yield* new WrongKind({ path: value, actual: info.type })
        const entries = yield* attempt(value, () => fs.readdir(value, { withFileTypes: true }), true)
        return entries.map((entry) => ({ name: entry.name, type: fileType(entry) }))
      }),
    write: (value, bytes) =>
      attempt(value, async () => {
        await fs.mkdir(path.dirname(value), { recursive: true })
        await fs.writeFile(value, bytes)
      }),
    remove: (value) => attempt(value, () => fs.rm(value, { recursive: true, force: true })),
    move: (from, to) =>
      Effect.gen(function* () {
        yield* stat(from, false)
        const destination = yield* stat(to, false).pipe(
          Effect.map((info) => (info.type === "directory" ? path.join(to, path.basename(from)) : to)),
          Effect.catchIf(
            (error) => error instanceof NotFound,
            () => Effect.succeed(to),
          ),
        )
        yield* attempt(from, () => fs.rename(from, destination))
      }),
    mkdir: (value) => attempt(value, () => fs.mkdir(value, { recursive: true }).then(() => undefined)),
    append: (value, bytes) => attempt(value, () => fs.appendFile(value, bytes)),
    realpath: (value) => attempt(value, () => fs.realpath(value), true),
    stream: (value, options) =>
      options?.bytesToRead !== undefined && options.bytesToRead <= 0
        ? Stream.empty
        : Stream.unwrap(
            Effect.map(
              Effect.acquireRelease(
                attempt(value, () => openChecked(value, options?.checked), true),
                (handle) => Effect.promise(() => handle.close()).pipe(Effect.ignore),
              ),
              (handle) =>
                paginate(options, STREAM_CHUNK_BYTES, (offset, length) =>
                  attempt(value, () => readRange(handle, offset, length), true),
                ),
            ),
          ),
  }

  return { spawner, overrides }
}

const READ_CHUNK_BYTES = 1024 * 1024

const wholeFileTooLarge = (value: string, size: number) =>
  new Error(`File of ${size} bytes exceeds the whole-file read limit of ${MAX_WHOLE_FILE_BYTES} bytes: ${value}`)
const readRange = async (handle: fs.FileHandle, offset: number, length: number) => {
  const buffer = new Uint8Array(length)
  const result = await handle.read(buffer, 0, length, offset)
  return buffer.subarray(0, result.bytesRead)
}

const stat = (value: string, follow: boolean) =>
  attempt(value, () => (follow ? fs.stat(value) : fs.lstat(value)), true).pipe(
    Effect.map(
      (stats): FileInfo => ({ type: fileType(stats), size: stats.size, mtimeMs: stats.mtimeMs, dev: stats.dev, ino: stats.ino }),
    ),
  )

/**
 * Opens the file a checked stream may serve (#2985, restoring the binding
 * #2750 added before the Environment refactor). With no checked identity
 * this is the plain by-name open. With one, the path must still
 * canonicalize to itself (a symlink swapped in after the check resolves
 * elsewhere and is refused) and the opened handle's dev/ino must equal the
 * checked object's (a rename-over replacement is a different object and is
 * refused) — both before any bytes are read from the handle. The accepted
 * bound is the BrowserFiles one: a delete-and-recreate that recycles the
 * same inode is indistinguishable from the checked object by this measure.
 */
const openChecked = async (value: string, checked?: { readonly dev: number; readonly ino: number }) => {
  if (!checked) return fs.open(value, "r")
  const canonical = await fs.realpath(value)
  if (canonical !== value) throw new Error("The file path changed after it was checked; refusing to stream.")
  const handle = await fs.open(value, "r")
  try {
    const info = await handle.stat()
    if (info.dev !== checked.dev || info.ino !== checked.ino)
      throw new Error("The file was replaced after it was checked; refusing to stream a different object.")
    if (!info.isFile()) throw new Error("Checked stream target is not a regular file.")
    return handle
  } catch (cause) {
    await handle.close()
    throw cause
  }
}

const fileType = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileType => {
  if (entry.isFile()) return "file"
  if (entry.isDirectory()) return "directory"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

function attempt<A>(value: string, run: () => Promise<A>): Effect.Effect<A, Failed>
function attempt<A>(value: string, run: () => Promise<A>, missing: true): Effect.Effect<A, NotFound | Failed>
function attempt<A>(value: string, run: () => Promise<A>, missing = false) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      missing && isMissing(cause) ? new NotFound({ path: value }) : new Failed({ path: value, cause }),
  })
}

const isMissing = (cause: unknown) =>
  cause !== null &&
  typeof cause === "object" &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR")

export * as EnvironmentLocal from "./local.js"
