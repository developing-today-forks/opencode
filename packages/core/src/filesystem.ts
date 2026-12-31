export * as FileSystem from "./filesystem.js"

import { Entry, FileSystem, FindInput, Write } from "@opencode/schema/filesystem"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { Context, Effect, Layer, Option, PlatformError, Schema, Stream } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { ProtectedPaths } from "@opencode/util/protected-paths"
import { Environment } from "./environment/index.js"
import { UnavailableError } from "./filesystem/error.js"
import { FileSystemSearch } from "./filesystem/search.js"
import { Location } from "./location.js"
import { AbsolutePath, PositiveInt, RelativePath } from "./schema.js"
import { pageLimit, pageOffset } from "./util/number.js"
export { Entry, Match, Submatch } from "@opencode/schema/filesystem"
export { UnavailableError } from "./filesystem/error.js"

export interface ReadInput {
  readonly path: RelativePath
}

export interface WriteInput {
  /** Absolute, or relative to the location directory. */
  readonly path: string
  readonly data: Uint8Array
}

/**
 * Write size cap (#2502): one fs.write body never exceeds 10 MiB — the same bound the
 * shell capture and VCS patch paths use. The check runs before any parent directory or
 * file is created, so a rejected write leaves no residue; the server maps it to 413.
 */
export const MAX_WRITE_BYTES = 10 * 1024 * 1024

/**
 * List page bounds (#2508): one fs.list response never carries more than
 * 200 entries — the page ceiling fs.find and session.list settled on
 * (#2488) — and defaults to 100 when the caller does not page explicitly.
 * The page is sliced from the sorted directory entries before `Entry`
 * construction, so a huge directory costs a name sort, not a full
 * materialisation of every entry.
 */
export const DEFAULT_LIST_LIMIT = 100
export const MAX_LIST_LIMIT = 200

export class WriteTooLargeError extends Schema.TaggedError<WriteTooLargeError>()("FileSystem.WriteTooLargeError", {
  path: Schema.String,
  size: Schema.Number,
  max: Schema.Number,
}) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("FileSystem.NotFoundError", {
  path: RelativePath,
}) {}

export class ProtectedPathError extends Schema.TaggedError<ProtectedPathError>()("FileSystem.ProtectedPathError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `Refusing to modify protected path ${this.path}: ${this.reason}`
  }
}

export class DirectoryNotFoundError extends Schema.TaggedError<DirectoryNotFoundError>()(
  "FileSystem.DirectoryNotFoundError",
  {
    directory: AbsolutePath,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Directory not found: ${this.directory}`
  }
}

export class DirectoryAccessDeniedError extends Schema.TaggedError<DirectoryAccessDeniedError>()(
  "FileSystem.DirectoryAccessDeniedError",
  {
    directory: AbsolutePath,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Access denied to directory: ${this.directory}`
  }
}

export const Content = Schema.Struct({
  uri: Schema.String,
  name: Schema.String.pipe(Schema.optional),
  content: Schema.String,
  encoding: Schema.Literals(["utf8", "base64"]),
  mime: Schema.String,
}).annotate({ identifier: "FileSystem.Content" })
export type Content = typeof Content.Type

export interface ListInput {
  readonly path?: string
  /** Page size, clamped to the 200-entry ceiling; defaults to 100. */
  readonly limit?: number
  /** Entries to skip in the directories-first sorted order; defaults to 0. */
  readonly offset?: number
}

export { FindInput, Write }

export const DEFAULT_SEARCH_LIMIT = 100
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000

export class GlobInput extends Schema.Class<GlobInput>("FileSystem.GlobInput")({
  pattern: Schema.String,
  path: Schema.optionalKey(RelativePath),
  hidden: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
}) {}

export class GrepInput extends Schema.Class<GrepInput>("FileSystem.GrepInput")({
  pattern: Schema.String,
  path: Schema.optionalKey(RelativePath),
  include: Schema.optionalKey(Schema.String),
  literal: Schema.optionalKey(Schema.Boolean),
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
}) {}

export const Event = FileSystem.Event

export interface File {
  readonly mime: string
  readonly size: number
  readonly mtime: Option.Option<Date>
  readonly stream: (options?: {
    readonly offset?: number
    readonly bytesToRead?: number
  }) => Stream.Stream<Uint8Array, PlatformError.PlatformError>
}

export interface Interface {
  readonly read: (input: ReadInput) => Effect.Effect<File, NotFoundError | UnavailableError>
  /** Fails with `NotFoundError` when the path is missing or is not a directory. */
  readonly list: (input?: ListInput) => Effect.Effect<Entry[], NotFoundError | UnavailableError>
  readonly find: (input: FindInput) => Effect.Effect<Entry[], UnavailableError>
  /** Writes inside the location or advertised OpenCode temp root; rejects protected and out-of-root targets. */
  readonly write: (
    input: WriteInput,
  ) => Effect.Effect<Write, WriteTooLargeError | NotFoundError | ProtectedPathError | UnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileSystem") {}

const UNAVAILABLE_MESSAGE = "Filesystem is not available in this environment (no execution plane)"

const mapMissing = <A>(
  effect: Effect.Effect<A, Environment.NotFound | Environment.WrongKind | Environment.Failed>,
  target: RelativePath,
): Effect.Effect<A, NotFoundError> =>
  effect.pipe(
    Effect.catchTags({
      "Environment.NotFound": () => Effect.fail(new NotFoundError({ path: target })),
      "Environment.WrongKind": () => Effect.fail(new NotFoundError({ path: target })),
      "Environment.Failed": Effect.die,
    }),
  )

const toStreamError = (target: string, cause: Environment.NotFound | Environment.WrongKind | Environment.Failed) =>
  PlatformError.systemError({
    _tag:
      cause._tag === "Environment.NotFound"
        ? "NotFound"
        : cause._tag === "Environment.WrongKind"
          ? "BadResource"
          : "Unknown",
    module: "FileSystem",
    method: "stream",
    pathOrDescriptor: target,
    cause,
  })

/** Canonicalizes a local directory and checks readability, classifying missing and unreadable paths. */
export const verifyDirectory = (
  fs: FSUtil.Interface,
  directory: AbsolutePath,
): Effect.Effect<string, DirectoryNotFoundError | DirectoryAccessDeniedError> =>
  fs.realPath(directory).pipe(
    // Linux realpath succeeds on an unreadable directory, so probe readability explicitly.
    Effect.tap((real) => fs.access(real, { readable: true })),
    Effect.catchReason(
      "PlatformError",
      "NotFound",
      (_, cause) => Effect.fail(new DirectoryNotFoundError({ directory, cause })),
      (_, cause) =>
        FSUtil.isAccessDenied(cause)
          ? Effect.fail(new DirectoryAccessDeniedError({ directory, cause }))
          : Effect.die(cause),
    ),
  )

const baseLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const search = yield* FileSystemSearch.Service
    const envPath = environment.path
    // A location with no execution plane cannot serve files; every other environment reports real
    // I/O failures through Environment.Failed, which stays a defect instead of a retryable 503.
    const unavailable = !environment.available

    // Directories outside the server host do not live on the host filesystem,
    // so a host realpath probe at boot would consult the wrong filesystem and
    // block construction when no matching local directory exists. Host
    // placements keep boot realpath canonicalization and symlink containment;
    // remote reads enforce lexical containment while isolation lives at the
    // remote sandbox or worker boundary.
    const root = environment.local ? yield* verifyDirectory(fs, location.directory) : location.directory

    const realPathOrExistingParent = (candidate: string): Effect.Effect<string> =>
      fs.realPath(candidate).pipe(
        Effect.catchReason(
          "PlatformError",
          "NotFound",
          () => {
            const parent = path.dirname(candidate)
            return parent === candidate ? Effect.succeed(candidate) : realPathOrExistingParent(parent)
          },
          (_, error) => Effect.die(error),
        ),
      )
    return Service.of({
      find: (input) =>
        unavailable ? Effect.fail(new UnavailableError({ message: UNAVAILABLE_MESSAGE })) : search.find(input),
      read: Effect.fn("FileSystem.read")(function* (input) {
        if (unavailable) return yield* new UnavailableError({ message: UNAVAILABLE_MESSAGE })
        if (input.path.includes("\u0000")) return yield* new NotFoundError({ path: input.path })
        const absolute = envPath.resolve(location.directory, input.path)
        if (!FSUtil.contains(location.directory, absolute, envPath))
          return yield* new NotFoundError({ path: input.path })
        const realpath = environment.local ? environment.files.realpath : undefined
        const target = realpath ? yield* mapMissing(realpath(absolute), input.path) : absolute
        if (realpath && !FSUtil.contains(root, target, envPath)) return yield* new NotFoundError({ path: input.path })
        // Zero-byte ranged read checks existence, file kind, size, and mtime without transferring file bytes
        // until the caller actually consumes stream().
        const probe = yield* mapMissing(environment.files.read(target, { offset: 0, length: 0 }), input.path)
        // Bind the lazy stream to the object this probe just checked (#2985,
        // restoring #2750): the checked identity crosses the Environment seam
        // and the backend refuses a post-read() symlink swap or rename-over
        // replacement before serving bytes. Backends whose probe carries no
        // identity (remote environments, where isolation lives at the
        // sandbox/worker boundary) stream unbound, as before.
        const checked =
          probe.info.dev !== undefined && probe.info.ino !== undefined
            ? { dev: probe.info.dev, ino: probe.info.ino }
            : undefined
        return {
          mime: FSUtil.mimeType(target),
          size: probe.info.size,
          mtime: probe.info.mtimeMs > 0 ? Option.some(new Date(probe.info.mtimeMs)) : Option.none(),
          stream: (options) =>
            Environment.stream(environment.files, target, checked ? { ...options, checked } : options).pipe(
              Stream.mapError((cause) => toStreamError(target, cause)),
            ),
        } satisfies File
      }),
      list: Effect.fn("FileSystem.list")(function* (input = {}) {
        if (unavailable) return yield* new UnavailableError({ message: UNAVAILABLE_MESSAGE })
        // Navigation can leave the cwd without activating another Location.
        const directory = envPath.resolve(location.directory, input.path ?? ".")
        const items = yield* mapMissing(environment.files.list(directory), RelativePath.make(input.path ?? "."))
        const entries = items
          .flatMap((item) => {
            if (item.type !== "file" && item.type !== "directory") return []
            const absolute = envPath.join(directory, item.name)
            const relative = envPath.relative(location.directory, absolute) || "."
            return [
              Entry.make({
                path: RelativePath.make(relative + (item.type === "directory" ? envPath.sep : "")),
                type: item.type,
              }),
            ]
          })
          .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "directory" ? -1 : 1))
        const limit = pageLimit(input.limit, { default: DEFAULT_LIST_LIMIT, max: MAX_LIST_LIMIT })
        const offset = pageOffset(input.offset)
        return entries.slice(offset, offset + limit)
      }),
      // Write is confined to the location or the advertised OpenCode temp root, so clients can
      // stage files in the environment's temp directory (e.g. /tmp) for tools to reference
      // without gaining arbitrary writes.
      write: Effect.fn("FileSystem.write")(function* (input) {
        if (input.data.byteLength > MAX_WRITE_BYTES)
          return yield* new WriteTooLargeError({
            path: input.path,
            size: input.data.byteLength,
            max: MAX_WRITE_BYTES,
          })
        if (unavailable) return yield* new UnavailableError({ message: UNAVAILABLE_MESSAGE })
        const target = envPath.resolve(location.directory, input.path)
        if (!FSUtil.contains(location.directory, target, envPath) && !FSUtil.contains(global.tmp, target, envPath))
          return yield* new NotFoundError({ path: RelativePath.make(input.path) })
        // Check the nearest existing path before creating parents. This rejects
        // an in-root lexical path whose existing symlink component redirects
        // the eventual write outside both allowed roots.
        if (!location.workspaceID && environment.local) {
          const policy = ProtectedPaths.buildPolicy({
            home: global.home,
            data: global.data,
            state: global.state,
            config: global.config,
            cache: global.cache,
          })
          const assertWritableLocal = (candidate: string) =>
            Effect.try({
              try: () => ProtectedPaths.assertWritable(candidate, policy),
              catch: (error) =>
                new ProtectedPathError({
                  path: candidate,
                  reason:
                    error instanceof ProtectedPaths.ProtectedPathError
                      ? error.reason
                      : error instanceof Error
                        ? error.message
                        : String(error),
                }),
            })
          yield* assertWritableLocal(target)
          const realTarget = yield* realPathOrExistingParent(target)
          if (!FSUtil.contains(root, realTarget) && !FSUtil.contains(global.tmp, realTarget))
            return yield* new NotFoundError({ path: RelativePath.make(input.path) })
          // Create the missing parents first, then re-canonicalize and
          // re-check before any file is written (#2887). The pre-check above
          // resolves only the nearest path that exists at that moment, so a
          // symlink planted (or a dangling symlink resolved) while the
          // parents are created can redirect the eventual write outside
          // both allowed roots; the environment write would follow it
          // unchecked. Binding the check to the parents actually created
          // closes that check-to-use window for the parent chain: on
          // re-check failure no file has been written yet.
          yield* fs.ensureDir(path.dirname(target)).pipe(Effect.orDie)
          const realAfterParents = yield* realPathOrExistingParent(target)
          if (!FSUtil.contains(root, realAfterParents) && !FSUtil.contains(global.tmp, realAfterParents))
            return yield* new NotFoundError({ path: RelativePath.make(input.path) })
          yield* assertWritableLocal(target)
        }
        yield* environment.files.write(target, input.data).pipe(Effect.orDie)
        return Write.make({ path: AbsolutePath.make(target) })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer: baseLayer,
  deps: [Environment.node, FSUtil.node, Location.node, FileSystemSearch.node, Global.node],
})
