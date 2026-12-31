import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Driver } from "./driver.js"
import {
  Failed,
  isValidReadRange,
  MAX_WHOLE_FILE_BYTES,
  NotFound,
  paginate,
  WrongKind,
  type FileInfo,
  type Files,
  type FileType,
} from "./files.js"

const STREAM_CHUNK_BYTES = 64 * 1024

/**
 * The host filesystem binding. Deliberately raw node:fs rather than effect's
 * FileSystem service or FSUtil: the contract needs lstat semantics (stat
 * reports "symlink"), and effect's node FileSystem stat always follows
 * symlinks. Nothing above the environment seam touches node:fs.
 */
export const localFiles: Files = {
  read: (value, range) =>
    Effect.gen(function* () {
      if (range !== undefined && !isValidReadRange(range)) {
        return yield* new Failed({ path: value, cause: new Error("Invalid read range") })
      }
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
      // Zero-size entries may be procfs/sysfs pseudo-files whose contents only materialize on read.
      const limit =
        info.size > 0
          ? Math.max(0, Math.min(range.length, info.size - range.offset))
          : Math.min(range.length, Number.MAX_SAFE_INTEGER - range.offset)
      if (limit === 0) return { info, bytes: new Uint8Array(0) }
      const bytes = yield* attempt(
        value,
        async () => {
          const handle = await fs.open(value, "r")
          try {
            return info.size > 0
              ? await readRange(handle, range.offset, limit)
              : await readUnknownRange(handle, range.offset, limit)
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
    attempt(value, () =>
      fs.writeFile(value, bytes).catch(async (cause: unknown) => {
        if (errorCode(cause) !== "ENOENT") throw cause
        await mkdir(path.dirname(value))
        await fs.writeFile(value, bytes)
      }),
    ),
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
  mkdir: (value) => attempt(value, () => mkdir(value)),
  append: (value, bytes) => attempt(value, () => fs.appendFile(value, bytes)),
  realpath: (value) => attempt(value, () => fs.realpath(value), true),
  stream: (value, options) =>
    options?.bytesToRead !== undefined && options.bytesToRead <= 0
      ? Stream.empty
      : Stream.unwrap(
          Effect.map(
            Effect.acquireRelease(
              attempt(value, () => openChecked(value, options?.checked), true),
              (handle) => Effect.tryPromise(() => handle.close()).pipe(Effect.ignore),
            ),
            (handle) =>
              paginate(options, STREAM_CHUNK_BYTES, (offset, length) =>
                attempt(value, () => readRange(handle, offset, length), true),
              ),
          ),
        ),
  writeStream: (value, chunks) =>
    Effect.gen(function* () {
      const temporary = path.join(path.dirname(value), `.opencode-copy-${randomUUID()}.tmp`)
      let moved = false
      yield* Effect.scoped(
        Effect.gen(function* () {
          // Stage replacements privately (0600) so restricted files never briefly widen; new files use default umask.
          const handle = yield* Effect.acquireRelease(
            Effect.uninterruptible(
              attempt(temporary, async () => {
                const initial = await fs.lstat(value).catch(() => undefined)
                return fs.open(temporary, "wx", initial?.isFile() ? 0o600 : 0o666)
              }),
            ),
            (file) => closeStagedFile(file, temporary, moved),
          )
          yield* Stream.runForEach(chunks, (bytes) =>
            bytes.length === 0
              ? Effect.void
              : Effect.uninterruptible(attempt(temporary, () => writeAll(handle, bytes))),
          )
          yield* Effect.uninterruptible(
            attempt(value, async () => {
              const existing = await fs.lstat(value).catch(() => undefined)
              // Permission bits only: a replaced file's setuid, setgid and sticky bits are never carried over.
              if (existing?.isFile() && process.platform !== "win32") await handle.chmod(existing.mode & 0o777)
              await handle.close()
              await fs.rename(temporary, value)
              moved = true
            }),
          )
        }),
      )
    }),
}

export const makeLocalDriver = (spawner: ChildProcessSpawner["Service"]): Driver => ({
  spawner,
  overrides: localFiles,
})

const READ_CHUNK_BYTES = 1024 * 1024

const wholeFileTooLarge = (value: string, size: number) =>
  new Error(`File of ${size} bytes exceeds the whole-file read limit of ${MAX_WHOLE_FILE_BYTES} bytes: ${value}`)

/**
 * Closes a staged replacement's handle and removes its temporary file unless it was moved into place. A close that fails,
 * which `Effect.promise` would turn into a defect `Effect.ignore` cannot catch, still removes the file.
 */
export const closeStagedFile = (file: Pick<fs.FileHandle, "close">, temporary: string, moved: boolean) =>
  Effect.tryPromise(() => file.close()).pipe(
    Effect.ignore,
    Effect.ensuring(
      moved ? Effect.void : Effect.tryPromise(() => fs.rm(temporary, { force: true })).pipe(Effect.ignore),
    ),
  )

const writeAll = async (handle: fs.FileHandle, bytes: Uint8Array) => {
  let offset = 0
  while (offset < bytes.length) {
    const written = await handle.write(bytes, offset, bytes.length - offset)
    if (written.bytesWritten === 0) throw new Error("Short write to temporary file")
    offset += written.bytesWritten
  }
}

const readRange = async (handle: fs.FileHandle, offset: number, length: number) => {
  if (length <= 0) return new Uint8Array(0)
  const buffer = new Uint8Array(length)
  let read = 0
  while (read < length) {
    const chunk = await handle.read(buffer, read, length - read, offset + read)
    if (chunk.bytesRead === 0) break
    read += chunk.bytesRead
  }
  return read === length ? buffer : buffer.subarray(0, read)
}

const readUnknownRange = async (handle: fs.FileHandle, offset: number, length: number) => {
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < length) {
    const size = Math.min(STREAM_CHUNK_BYTES, length - total)
    const scratch = new Uint8Array(size)
    const chunk = await handle.read(scratch, 0, size, offset + total)
    if (chunk.bytesRead === 0) break
    chunks.push(chunk.bytesRead === size ? scratch : scratch.slice(0, chunk.bytesRead))
    total += chunk.bytesRead
  }
  if (chunks.length <= 1) return chunks[0] ?? new Uint8Array(0)
  const buffer = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    buffer.set(chunk, pos)
    pos += chunk.byteLength
  }
  return buffer
}

const stat = (value: string, follow: boolean) =>
  attempt(value, () => (follow ? fs.stat(value) : fs.lstat(value)), true).pipe(
    Effect.map(
      (stats): FileInfo => ({
        type: fileType(stats),
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        dev: stats.dev,
        ino: stats.ino,
      }),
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

const mkdir = (value: string): Promise<void> =>
  fs.mkdir(value, { recursive: true }).then(
    () => undefined,
    async (cause: unknown) => {
      const code = errorCode(cause)
      // Bun on Windows can throw EEXIST in recursive mode (oven-sh/bun#21901), and
      // CreateDirectoryW returns ERROR_ACCESS_DENIED (EPERM) on existing volume roots.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw cause
      const existing = await fs.stat(value).catch(() => undefined)
      if (!existing?.isDirectory()) throw cause
    },
  )

const errorCode = (cause: unknown) =>
  cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined

const isMissing = (cause: unknown) => {
  const code = errorCode(cause)
  return code === "ENOENT" || code === "ENOTDIR"
}
