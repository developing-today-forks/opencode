import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer, Option, PlatformError, Stream } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FileSystem } from "@opencode/core/filesystem"
import { Location } from "@opencode/core/location"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Workspace } from "@opencode/core/workspace"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const provide = (directory: string, workspaceID?: Workspace.ID) =>
  Effect.provide(
    LayerNode.compile(FileSystem.node, {
      replacements: [
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make(directory), workspaceID })),
          ),
        ),
      ],
    }),
  )

const withTmp = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  tmpdirScoped().pipe(Effect.flatMap((tmp) => f(tmp.path)))

describe("FileSystem", () => {
  it.live("reads text and binary files", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "text.txt"), "hello"))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "data.bin"), Buffer.from([0, 1, 2, 3, 4])))
        const service = yield* FileSystem.Service
        const text = yield* service.read({ path: RelativePath.make("text.txt") })
        const binary = yield* service.read({ path: RelativePath.make("data.bin") })
        expect(new TextDecoder().decode(yield* Stream.mkUint8Array(text.stream()))).toBe("hello")
        expect(text.mime).toBe("text/plain")
        expect(text.size).toBe(5)
        expect(Option.isSome(text.mtime)).toBe(true)
        expect(yield* Stream.mkUint8Array(binary.stream())).toEqual(new Uint8Array([0, 1, 2, 3, 4]))
        expect(yield* Stream.mkUint8Array(binary.stream({ offset: 1, bytesToRead: 3 }))).toEqual(
          new Uint8Array([1, 2, 3]),
        )
      }).pipe(provide(directory)),
    ),
  )

  it.live("lists direct children", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "src")))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "README.md"), "# Test"))
        const filesystem = yield* FileSystem.Service
        const entries = yield* filesystem.list()
        expect(entries.map((entry) => ({ path: entry.path, type: entry.type }))).toEqual([
          { path: RelativePath.make("src" + path.sep), type: "directory" },
          { path: RelativePath.make("README.md"), type: "file" },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("bounds list pages at the ceiling and pages through with offset", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        // 250 files: more than the 200-entry page ceiling (#2508).
        yield* Effect.promise(() =>
          Promise.all(
            Array.from({ length: 250 }, (_, i) =>
              fs.writeFile(path.join(directory, `file-${String(i).padStart(3, "0")}.txt`), "x"),
            ),
          ),
        )
        const filesystem = yield* FileSystem.Service
        const first = yield* filesystem.list()
        expect(first).toHaveLength(100)
        const capped = yield* filesystem.list({ limit: 500 })
        expect(capped).toHaveLength(200)
        const second = yield* filesystem.list({ limit: 100, offset: 100 })
        const third = yield* filesystem.list({ limit: 100, offset: 200 })
        expect(second).toHaveLength(100)
        expect(third).toHaveLength(50)
        // The pages are disjoint slices of one deterministic sorted order.
        const paged = [...first, ...second, ...third].map((entry) => entry.path)
        expect(new Set(paged).size).toBe(250)
        expect(paged).toEqual([...paged].sort((a, b) => a.localeCompare(b)))
        expect(capped.map((entry) => entry.path)).toEqual(paged.slice(0, 200))
      }).pipe(provide(directory)),
    ),
  )

  it.live("skips host canonicalization for workspace locations at boot", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        // The directory exists only inside the workspace, so boot must not
        // require it to exist on the host. Operations still access the host
        // filesystem per call (#44568); only boot canonicalization is skipped.
        const missing = path.join(directory, "workspace-only")
        const workspace = yield* FileSystem.Service.pipe(
          provide(missing, Workspace.ID.make("wrk_filesystem")),
          Effect.exit,
        )
        expect(Exit.isSuccess(workspace)).toBe(true)

        // A local ref with the same missing directory keeps failing boot:
        // host realpath canonicalization stays load-bearing for local placements.
        const local = yield* FileSystem.Service.pipe(provide(missing), Effect.exit)
        expect(Exit.isFailure(local)).toBe(true)
        if (Exit.isFailure(local)) {
          const error = Cause.findErrorOption(local.cause)
          expect(error).toMatchObject({
            _tag: "Some",
            value: {
              _tag: "FileSystem.DirectoryNotFoundError",
              directory: missing,
              message: `Directory not found: ${missing}`,
            },
          })
        }
      }),
    ),
  )

  for (const input of [
    { reason: "PermissionDenied", code: "EACCES", denied: true },
    { reason: "Unknown", code: "EPERM", denied: true },
    { reason: "Unknown", code: "EIO", denied: false },
  ] as const) {
    it.live(`classifies directory initialization failure ${input.code}`, () =>
      withTmp((directory) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const cause = PlatformError.systemError({
            _tag: input.reason,
            module: "FileSystem",
            method: "realPath",
            pathOrDescriptor: directory,
            cause: Object.assign(new Error(input.code), { code: input.code }),
          })
          const result = yield* FileSystem.Service.pipe(
            Effect.provide(
              LayerNode.compile(FileSystem.node, {
                replacements: [
                  Location.node.replace(
                    Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(directory) })),
                  ),
                  FSUtil.node.replace(
                    Layer.succeed(FSUtil.Service, {
                      ...filesystem,
                      realPath: (target) => (target === directory ? Effect.fail(cause) : filesystem.realPath(target)),
                    }),
                  ),
                ],
              }),
            ),
            Effect.exit,
          )
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) {
            if (input.denied) {
              expect(Cause.findErrorOption(result.cause)).toMatchObject({
                _tag: "Some",
                value: {
                  _tag: "FileSystem.DirectoryAccessDeniedError",
                  directory,
                  cause,
                  message: `Access denied to directory: ${directory}`,
                },
              })
              return
            }
            expect(result.cause.reasons.filter(Cause.isDieReason)).toMatchObject([{ defect: cause }])
          }
        }).pipe(Effect.provide(LayerNode.compile(FSUtil.node))),
      ),
    )
  }

  it.live("lists parents and siblings with paths relative to the current location", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const current = path.join(directory, "current")
        yield* Effect.promise(() => fs.mkdir(current))
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "sibling")))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "sibling", "file.txt"), "outside"))
        yield* Effect.gen(function* () {
          const filesystem = yield* FileSystem.Service
          const parent = yield* filesystem.list({ path: RelativePath.make("..") })
          expect(parent).toHaveLength(2)
          expect(parent.map((entry) => ({ path: entry.path, type: entry.type }))).toEqual(
            expect.arrayContaining([
              { path: "." + path.sep, type: "directory" },
              { path: path.join("..", "sibling") + path.sep, type: "directory" },
            ]),
          )
          const sibling = yield* filesystem.list({ path: RelativePath.make("../sibling") })
          expect(sibling.map((entry) => ({ path: entry.path, type: entry.type }))).toEqual([
            { path: RelativePath.make(path.join("..", "sibling", "file.txt")), type: "file" },
          ])
          const absolute = yield* filesystem.list({ path: path.join(directory, "sibling") })
          expect(absolute).toEqual(sibling)
          const missing = yield* Effect.flip(filesystem.list({ path: RelativePath.make("missing") }))
          expect(missing).toBeInstanceOf(FileSystem.NotFoundError)
          const file = yield* Effect.flip(filesystem.list({ path: RelativePath.make("../sibling/file.txt") }))
          expect(file).toBeInstanceOf(FileSystem.NotFoundError)
        }).pipe(provide(current))
      }),
    ),
  )

  it.live("canonicalizes local symlinked directories", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const real = path.join(directory, "real")
        yield* Effect.promise(() => fs.mkdir(real))
        yield* Effect.promise(() => fs.writeFile(path.join(real, "file.txt"), "linked"))
        const link = path.join(directory, "link")
        yield* Effect.promise(() => fs.symlink(real, link))
        // Reads resolve through the symlink only because boot canonicalized
        // the location root to the real directory.
        const read = yield* FileSystem.Service.pipe(
          Effect.flatMap((service) => service.read({ path: RelativePath.make("file.txt") })),
          Effect.flatMap((file) => Stream.mkUint8Array(file.stream())),
          provide(link),
        )
        expect(new TextDecoder().decode(read)).toBe("linked")
      }),
    ),
  )

  it.live("rejects lexical escapes", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const current = path.join(directory, "current")
        yield* Effect.promise(() => fs.mkdir(current))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "outside.txt"), "outside"))
        yield* Effect.gen(function* () {
          const filesystem = yield* FileSystem.Service
          const result = yield* filesystem.read({ path: RelativePath.make("../outside.txt") }).pipe(Effect.exit)
          expect(Exit.isFailure(result)).toBe(true)
        }).pipe(provide(current))
      }),
    ),
  )

  it.live("allows listing through an external symlink without allowing file reads", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const current = path.join(directory, "current")
        const outside = path.join(directory, "outside")
        yield* Effect.promise(() => fs.mkdir(current))
        yield* Effect.promise(() => fs.mkdir(outside))
        yield* Effect.promise(() => fs.writeFile(path.join(outside, "file.txt"), "outside"))
        yield* Effect.promise(() => fs.symlink(outside, path.join(current, "link"), "junction"))
        yield* Effect.gen(function* () {
          const filesystem = yield* FileSystem.Service
          const entries = yield* filesystem.list({ path: RelativePath.make("link") })
          expect(entries.map((entry) => ({ path: entry.path, type: entry.type }))).toEqual([
            { path: RelativePath.make(path.join("link", "file.txt")), type: "file" },
          ])
          const result = yield* filesystem.read({ path: RelativePath.make("link/file.txt") }).pipe(Effect.exit)
          expect(Exit.isFailure(result)).toBe(true)
        }).pipe(provide(current))
      }),
    ),
  )

  it.live("refuses to stream a file swapped for an outside symlink after read returns", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const current = path.join(directory, "current")
        yield* Effect.promise(() => fs.mkdir(current))
        yield* Effect.promise(() => fs.writeFile(path.join(current, "doc.txt"), "inside"))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "secret.txt"), "outside-secret"))
        yield* Effect.gen(function* () {
          const filesystem = yield* FileSystem.Service
          const file = yield* filesystem.read({ path: RelativePath.make("doc.txt") })
          // The swap sits squarely in the window the lazy stream used to
          // leave open: read() has returned, the stream has not run yet.
          yield* Effect.promise(() => fs.rm(path.join(current, "doc.txt")))
          yield* Effect.promise(() => fs.symlink(path.join(directory, "secret.txt"), path.join(current, "doc.txt")))
          const result = yield* Stream.mkUint8Array(file.stream()).pipe(Effect.exit)
          expect(Exit.isFailure(result)).toBe(true)
        }).pipe(provide(current))
      }),
    ),
  )

  it.live("refuses to stream a file replaced after read returns", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "doc.txt"), "original"))
        const filesystem = yield* FileSystem.Service
        const file = yield* filesystem.read({ path: RelativePath.make("doc.txt") })
        // Rename-over is the atomic replacement shape editors use; the
        // staging file is created while the original still exists, so the
        // name afterwards points at a different object than read() checked.
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "staging.txt"), "replaced"))
        yield* Effect.promise(() => fs.rename(path.join(directory, "staging.txt"), path.join(directory, "doc.txt")))
        const result = yield* Stream.mkUint8Array(file.stream()).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
      }).pipe(provide(directory)),
    ),
  )
})

describe("FileSystem.write parent revalidation (#2887)", () => {
  it.live("rejects a write whose missing parents resolve through a dangling symlink to outside", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const outside = path.join(directory, "outside-target")
        // Dangling symlink: the target does not exist yet, so the pre-write
        // nearest-existing-ancestor check falls back to the location itself
        // and passes. Creating the missing parents follows the link and
        // creates the outside directory; only the post-creation
        // re-canonicalization can see the escape before a file is written.
        yield* Effect.promise(() => fs.symlink(outside, path.join(directory, "a"), "junction"))
        const service = yield* FileSystem.Service
        const exit = yield* service
          .write({ path: "a/b/file.txt", data: new TextEncoder().encode("must not be written") })
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(FileSystem.NotFoundError)
        }
        const escaped = yield* Effect.promise(() =>
          fs.stat(path.join(outside, "b", "file.txt")).then(
            () => true,
            () => false,
          ),
        )
        expect(escaped).toBe(false)
      }).pipe(provide(directory)),
    ),
  )

  it.live("still writes through ordinary missing parents inside the location", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const service = yield* FileSystem.Service
        const written = yield* service.write({
          path: "x/y/file.txt",
          data: new TextEncoder().encode("inside"),
        })
        expect(written.path).toBe(AbsolutePath.make(path.join(directory, "x", "y", "file.txt")))
        const content = yield* Effect.promise(() => fs.readFile(path.join(directory, "x", "y", "file.txt"), "utf8"))
        expect(content).toBe("inside")
      }).pipe(provide(directory)),
    ),
  )
})

describe("FileSystem.write size cap (#2502)", () => {
  it.live("rejects a body over MAX_WRITE_BYTES and leaves no residue", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const service = yield* FileSystem.Service
        const exit = yield* service
          .write({ path: "nested/deep/big.bin", data: new Uint8Array(FileSystem.MAX_WRITE_BYTES + 1) })
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(FileSystem.WriteTooLargeError)
        }
        const residue = yield* Effect.promise(() =>
          fs.stat(path.join(directory, "nested")).then(
            () => true,
            () => false,
          ),
        )
        expect(residue).toBe(false)
      }).pipe(provide(directory)),
    ),
  )

  it.live("writes a body at the cap", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const service = yield* FileSystem.Service
        const written = yield* service.write({
          path: "at-cap.bin",
          data: new Uint8Array(FileSystem.MAX_WRITE_BYTES),
        })
        expect(written.path).toBe(AbsolutePath.make(path.join(directory, "at-cap.bin")))
        const stat = yield* Effect.promise(() => fs.stat(path.join(directory, "at-cap.bin")))
        expect(stat.size).toBe(FileSystem.MAX_WRITE_BYTES)
      }).pipe(provide(directory)),
    ),
  )
})
