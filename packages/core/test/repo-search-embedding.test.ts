import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { Embeddings } from "@opencode/core/embeddings"
import { RepoSearchEmbedding } from "@opencode/core/repo-search-embedding"
import { RepoSearchChunk } from "@opencode/core/repo-search/chunk"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const temp = Effect.acquireRelease(
  Effect.promise(() => tmpdir("repo-search-model-")),
  (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
).pipe(Effect.map((dir) => dir.path))

const write = (root: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([file, content]) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await fs.writeFile(path.join(root, file), content)
      }),
    ),
  )

/**
 * Replaces a snapshot file with a new file object (staged write, then rename over it) while the old object stays
 * hard-linked, so its inode cannot be reused. Oracle: the observed `dev:ino` always changes, whatever the
 * filesystem's timestamp granularity, so a same-size replacement can never look unchanged to the generation check.
 */
async function replaceFile(file: string, content: string) {
  const before = await fs.stat(file, { bigint: true })
  await fs.link(file, `${file}.replaced-${before.ino}`)
  await fs.writeFile(`${file}.staged`, content)
  await fs.rename(`${file}.staged`, file)
  const after = await fs.stat(file, { bigint: true })
  if (after.ino === before.ino) throw new Error(`replacing ${file} kept inode ${before.ino}`)
}

const replace = (file: string, content: string) => Effect.promise(() => replaceFile(file, content))

/** The expected error of a failed exit, or undefined; never a defect. */
const failure = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

const posixUser = process.platform !== "win32" && process.getuid?.() !== 0
// Directory traversal permissions are not enforceable by chmod on Windows or for a privileged test process.
const accessTest = posixUser ? it.live : it.live.skip

// A snapshot laid out as the native loader reads it: transformers.js tokenizer files and the ONNX graph.
const SNAPSHOT = {
  "tokenizer.json": '{"model":"unigram-v1"}',
  "tokenizer_config.json": '{"model_max_length":8192}',
  "onnx/model_int8.onnx": "graph-bytes-v1",
}

const arctic = Embeddings.DEFAULT_EMBEDDING_MODEL!

/** The registered model, pointed at a test snapshot directory instead of the user's model cache. */
const modelAt = (snapshotDir: string): Embeddings.EmbeddingModel => ({
  ...arctic,
  backend: { ...arctic.backend, snapshotEnv: undefined, snapshotDir },
})

/** The broker fake records each call; `during` runs while "inference" is in flight. */
const adapter = (model: Embeddings.EmbeddingModel, fail?: string, during?: () => Promise<void>) =>
  Effect.gen(function* () {
    const calls: Embeddings.EmbedInput[] = []
    const embeddings = Embeddings.Service.of({
      embed: (input) =>
        fail
          ? Effect.fail(new Embeddings.UnavailableError({ message: fail }))
          : Effect.promise(async () => {
              calls.push(input)
              await during?.()
              return { vectors: input.inputs.map(() => Array.from({ length: 768 }, () => 0.036)), promptTokens: 0 }
            }),
    })
    const service = yield* RepoSearchEmbedding.Service.pipe(
      Effect.provide(
        RepoSearchEmbedding.layer(model).pipe(Layer.provide(Layer.succeed(Embeddings.Service, embeddings))),
      ),
    )
    return { calls, service }
  })

const space = (service: RepoSearchEmbedding.Interface) =>
  service.resolve.pipe(
    Effect.map((resolved) => {
      if (!("embedder" in resolved)) throw new Error(`expected a local model: ${resolved.unavailable}`)
      return resolved.embedder
    }),
  )

describe("RepoSearchEmbedding", () => {
  it.live("reports lexical-only for a missing snapshot and never calls the broker", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      const { calls, service } = yield* adapter(modelAt(path.join(directory, "absent")))
      const resolved = yield* service.resolve
      expect(resolved).toEqual({
        unavailable: `local embedding model snapshot ${path.join(directory, "absent")} is missing tokenizer.json, onnx/model_int8.onnx`,
      })
      expect(calls).toEqual([])
    }),
  )

  it.live("embeds raw documents in the background and prefixed queries interactively under its space identity", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const { calls, service } = yield* adapter(modelAt(directory))
      const embedder = yield* space(service)
      expect(embedder.dimensions).toBe(768)
      expect(embedder.space).toStartWith("local-embed/snowflake-arctic-embed-m-v2.0|snapshot=")
      expect(embedder.space).toContain(`|dimensions=768|chunker=${RepoSearchChunk.VERSION}|`)

      yield* embedder.embed(["# Invoices\n"], "document")
      yield* embedder.embed(["how are invoices produced"], "query")
      expect(calls.map((call) => [call.inputs, call.priority, call.dimensions, call.model.ref])).toEqual([
        [["# Invoices\n"], "background", 768, arctic.ref],
        [["query: how are invoices produced"], "interactive", 768, arctic.ref],
      ])
      // The broker's worker identity is the space plus the file generation it was prepared from.
      for (const call of calls) {
        expect(call.identity).toStartWith(`${embedder.space}|generation=`)
        expect(call.identity!.slice(`${embedder.space}|generation=`.length)).toMatch(/^[0-9a-f]{64}$/)
      }
      // Pinned to the canonical directory it fingerprinted; no environment variable can redirect it.
      for (const call of calls)
        expect(call.model.backend).toMatchObject({
          snapshotEnv: undefined,
          snapshotDir: yield* Effect.promise(() => fs.realpath(directory)),
          onnxFile: "onnx/model_int8.onnx",
        })
    }),
  )

  it.live("derives a new space and broker identity when any loaded snapshot file is replaced", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const { service } = yield* adapter(modelAt(directory))
      const original = (yield* space(service)).space
      expect((yield* space(service)).space).toBe(original)

      // Same path and the same size: only the content and the file object differ.
      yield* replace(path.join(directory, "onnx/model_int8.onnx"), "graph-bytes-v2")
      const graph = (yield* space(service)).space
      expect(graph).not.toBe(original)

      yield* replace(path.join(directory, "tokenizer_config.json"), '{"model_max_length":4096}')
      const tokenizer = (yield* space(service)).space
      expect(new Set([original, graph, tokenizer]).size).toBe(3)

      // External weights beside the graph are loaded too.
      yield* write(directory, { "onnx/model_int8.onnx_data": "weights" })
      expect((yield* space(service)).space).not.toBe(tokenizer)

      // Restoring the original bytes restores the original space: the identity is content, not time.
      yield* Effect.promise(() => fs.rm(path.join(directory, "onnx/model_int8.onnx_data")))
      yield* replace(path.join(directory, "onnx/model_int8.onnx"), SNAPSHOT["onnx/model_int8.onnx"])
      yield* replace(path.join(directory, "tokenizer_config.json"), SNAPSHOT["tokenizer_config.json"])
      expect((yield* space(service)).space).toBe(original)
    }),
  )

  it.live("reuses a restored space's vectors but never a worker loaded from an intervening generation", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const graph = path.join(directory, "onnx/model_int8.onnx")
      const { calls, service } = yield* adapter(modelAt(directory))
      const first = yield* space(service)
      yield* first.embed(["text"], "document")
      yield* replace(graph, "graph-bytes-v2")
      const intervening = yield* space(service)
      yield* intervening.embed(["text"], "document")
      // Every replaced object stays linked, so the restored graph is a third file object with the original bytes.
      yield* replace(graph, SNAPSHOT["onnx/model_int8.onnx"])
      const restored = yield* space(service)
      yield* restored.embed(["text"], "document")
      expect(restored.space).toBe(first.space)
      expect(new Set(calls.map((call) => call.identity)).size).toBe(3)
    }),
  )

  it.live("refuses a prepared embedder whose snapshot changed, before inference and without calling the broker", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const { calls, service } = yield* adapter(modelAt(directory))
      const embedder = yield* space(service)
      yield* replace(path.join(directory, "onnx/model_int8.onnx"), "graph-bytes-v2")
      const refused = yield* embedder.embed(["one document"], "document").pipe(Effect.flip)
      expect(refused.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      expect(calls).toEqual([])
    }),
  )

  it.live("discards vectors when the snapshot changes while inference runs", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const { calls, service } = yield* adapter(modelAt(directory), undefined, () =>
        replaceFile(path.join(directory, "onnx/model_int8.onnx"), "graph-bytes-v2"),
      )
      const refused = yield* (yield* space(service)).embed(["one document"], "document").pipe(Effect.flip)
      expect(refused.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      expect(calls).toHaveLength(1)
    }),
  )

  it.live("stays bound to the snapshot it fingerprinted when its environment override changes", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      const a = path.join(directory, "a")
      const b = path.join(directory, "b")
      yield* write(a, SNAPSHOT)
      yield* write(b, { ...SNAPSHOT, "onnx/model_int8.onnx": "graph-bytes-b" })
      const key = "REPO_SEARCH_EMBEDDING_TEST_SNAPSHOT"
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.env[key] = a
        }),
        () => Effect.sync(() => delete process.env[key]),
      )
      const { calls, service } = yield* adapter({ ...arctic, backend: { ...arctic.backend, snapshotEnv: key } })
      const embedder = yield* space(service)
      process.env[key] = b
      yield* embedder.embed(["one document"], "document")
      expect(calls.map((call) => call.model.backend.snapshotDir)).toEqual([yield* Effect.promise(() => fs.realpath(a))])
      expect(calls.map((call) => call.model.backend.snapshotEnv)).toEqual([undefined])
    }),
  )

  it.live("follows a snapshot symlinked into a blob store, as the Hugging Face cache lays it out", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const directory = yield* temp
      yield* write(directory, { "blobs/a": SNAPSHOT["tokenizer.json"], "blobs/b": SNAPSHOT["onnx/model_int8.onnx"] })
      yield* write(path.join(directory, "copy"), SNAPSHOT)
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(directory, "linked/onnx"), { recursive: true })
        await fs.symlink(path.join(directory, "blobs/a"), path.join(directory, "linked/tokenizer.json"))
        await fs.symlink(path.join(directory, "blobs/b"), path.join(directory, "linked/onnx/model_int8.onnx"))
        await fs.writeFile(path.join(directory, "linked/tokenizer_config.json"), SNAPSHOT["tokenizer_config.json"])
      })
      const linked = yield* adapter(modelAt(path.join(directory, "linked")))
      const copy = yield* adapter(modelAt(path.join(directory, "copy")))
      expect((yield* space(linked.service)).space).toBe((yield* space(copy.service)).space)
    }),
  )

  it.live("refuses a prepared embedder when a snapshot link is swapped A->B->A", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const directory = yield* temp
      yield* write(directory, {
        "blobs/a": SNAPSHOT["tokenizer.json"],
        "blobs/b": SNAPSHOT["onnx/model_int8.onnx"],
        "blobs/c": "graph-bytes-other",
      })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(directory, "linked/onnx"), { recursive: true })
        await fs.symlink(path.join(directory, "blobs/a"), path.join(directory, "linked/tokenizer.json"))
        await fs.symlink(path.join(directory, "blobs/b"), path.join(directory, "linked/onnx/model_int8.onnx"))
        await fs.writeFile(path.join(directory, "linked/tokenizer_config.json"), SNAPSHOT["tokenizer_config.json"])
      })
      const { calls, service } = yield* adapter(modelAt(path.join(directory, "linked")))
      const embedder = yield* space(service)
      // Swap the graph link to another blob and back: the canonical target
      // is A again, but the link object itself was replaced (#3233).
      yield* Effect.promise(async () => {
        const graph = path.join(directory, "linked/onnx/model_int8.onnx")
        await fs.rm(graph)
        await fs.symlink(path.join(directory, "blobs/c"), graph)
        await fs.rm(graph)
        await fs.symlink(path.join(directory, "blobs/b"), graph)
      })
      const refused = yield* embedder.embed(["one document"], "document").pipe(Effect.flip)
      expect(refused.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      expect(calls).toEqual([])
    }),
  )

  it.live("refuses a prepared embedder when a tokenizer link is swapped A->B->A", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const directory = yield* temp
      yield* write(directory, {
        "blobs/a": SNAPSHOT["tokenizer.json"],
        "blobs/b": SNAPSHOT["onnx/model_int8.onnx"],
        "blobs/c": "tokenizer-bytes-other",
      })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(directory, "linked/onnx"), { recursive: true })
        await fs.symlink(path.join(directory, "blobs/a"), path.join(directory, "linked/tokenizer.json"))
        await fs.symlink(path.join(directory, "blobs/b"), path.join(directory, "linked/onnx/model_int8.onnx"))
        await fs.writeFile(path.join(directory, "linked/tokenizer_config.json"), SNAPSHOT["tokenizer_config.json"])
      })
      const { calls, service } = yield* adapter(modelAt(path.join(directory, "linked")))
      const embedder = yield* space(service)
      // Swap the tokenizer link to another blob and back: the canonical
      // target is A again, but the link object itself was replaced (#3233).
      yield* Effect.promise(async () => {
        const tokenizer = path.join(directory, "linked/tokenizer.json")
        await fs.rm(tokenizer)
        await fs.symlink(path.join(directory, "blobs/c"), tokenizer)
        await fs.rm(tokenizer)
        await fs.symlink(path.join(directory, "blobs/a"), tokenizer)
      })
      const refused = yield* embedder.embed(["one document"], "document").pipe(Effect.flip)
      expect(refused.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      expect(calls).toEqual([])
    }),
  )

  it.live("reports a broker failure as an embedding error, not a vector", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const { service } = yield* adapter(modelAt(directory), "Native embedding worker exited")
      const embedder = yield* space(service)
      expect(yield* embedder.embed(["text"], "document").pipe(Effect.flip)).toEqual({
        message: "Native embedding worker exited",
      })
    }),
  )

  it.live("reports native embeddings unavailable in the Node bundle before preparing or hashing the snapshot", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      const expected = {
        unavailable:
          "native-onnx embeddings are unsupported in the Node bundle; use the Bun build for native embeddings",
      }
      const previous = process.env.OPENCODE_NODE_BUNDLE
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.env.OPENCODE_NODE_BUNDLE = "1"
        }),
        () =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_NODE_BUNDLE
            else process.env.OPENCODE_NODE_BUNDLE = previous
          }),
      )

      // Oracle 1 (all platforms): an absent snapshot would fail preparation first if the guard ran after prepare().
      const absent = yield* adapter(modelAt(path.join(directory, "absent")))
      expect(yield* absent.service.resolve).toEqual(expected)
      expect(absent.calls).toEqual([])

      // Oracle 2 (POSIX non-root): required files exist and stat cleanly, but hashing the ONNX graph fails with EACCES.
      if (process.platform === "win32" || process.getuid?.() === 0) return
      const snapshot = path.join(directory, "unreadable")
      yield* write(snapshot, SNAPSHOT)
      const graph = path.join(snapshot, "onnx/model_int8.onnx")
      yield* Effect.acquireRelease(
        Effect.promise(() => fs.chmod(graph, 0o000)),
        () => Effect.promise(() => fs.chmod(graph, 0o644)),
      )
      const unreadable = yield* adapter(modelAt(snapshot))
      expect(yield* unreadable.service.resolve).toEqual(expected)
      expect(unreadable.calls).toEqual([])
    }),
  )

  // Captured generation validation must turn expected filesystem errors into typed failures: a defect kills the
  // background worker fiber and turns a foreground query into a crash instead of a labeled lexical fallback.
  // A file mode does not make stat fail, so these make the GRAPH DIRECTORY unsearchable (POSIX, non-root only).
  accessTest("fails typed, not with a defect, when a captured embedder's graph directory becomes inaccessible", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const graphDirectory = path.join(directory, "onnx")
      const { calls, service } = yield* adapter(modelAt(directory))
      const embedder = yield* space(service)
      yield* Effect.acquireRelease(
        Effect.promise(() => fs.chmod(graphDirectory, 0o000)),
        () => Effect.promise(() => fs.chmod(graphDirectory, 0o755)),
      )
      // Precondition, so the test cannot pass vacuously: the graph's path no longer resolves.
      expect(
        yield* Effect.promise(() =>
          fs.realpath(path.join(graphDirectory, "model_int8.onnx")).then(
            () => "resolved",
            (error: NodeJS.ErrnoException) => error.code,
          ),
        ),
      ).toBe("EACCES")

      const exit = yield* Effect.exit(embedder.embed(["one document"], "document"))
      expect({
        failed: Exit.isFailure(exit),
        died: Exit.isFailure(exit) && Cause.hasDies(exit.cause),
        message: typeof failure(exit)?.message,
      }).toEqual({ failed: true, died: false, message: "string" })
      // An unverifiable generation never reaches the native broker.
      expect(calls).toEqual([])
      // Resolving again while inaccessible degrades to a typed lexical-only reason, never a vector source.
      expect(yield* service.resolve).toEqual({ unavailable: expect.any(String) })

      // Access restored: a newly resolved adapter embeds again.
      yield* Effect.promise(() => fs.chmod(graphDirectory, 0o755))
      const restored = yield* space(service)
      expect(yield* restored.embed(["one document"], "document")).toHaveLength(1)
      expect(calls).toHaveLength(1)
    }),
  )

  accessTest("fails typed and discards vectors when the graph directory becomes inaccessible during inference", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const graphDirectory = path.join(directory, "onnx")
      // Registered before the fault, so the directory is searchable again however the test ends.
      yield* Effect.acquireRelease(Effect.void, () => Effect.promise(() => fs.chmod(graphDirectory, 0o755)))
      const fault = { armed: true }
      const { calls, service } = yield* adapter(modelAt(directory), undefined, async () => {
        if (!fault.armed) return
        fault.armed = false
        await fs.chmod(graphDirectory, 0o000)
      })
      const embedder = yield* space(service)
      const exit = yield* Effect.exit(embedder.embed(["one document"], "document"))
      expect({
        failed: Exit.isFailure(exit),
        died: Exit.isFailure(exit) && Cause.hasDies(exit.cause),
        message: typeof failure(exit)?.message,
      }).toEqual({ failed: true, died: false, message: "string" })
      // Inference ran once; its vectors were discarded rather than returned.
      expect(calls).toHaveLength(1)

      yield* Effect.promise(() => fs.chmod(graphDirectory, 0o755))
      const restored = yield* space(service)
      expect(yield* restored.embed(["one document"], "document")).toHaveLength(1)
      expect(calls).toHaveLength(2)
    }),
  )

  // Complements the access case on every platform; it does not claim to place the narrow realpath/stat race.
  it.live(
    "refuses typed when a fingerprinted graph disappears, reports it missing, and embeds again once restored",
    () =>
      Effect.gen(function* () {
        const directory = yield* temp
        yield* write(directory, SNAPSHOT)
        const graph = path.join(directory, "onnx/model_int8.onnx")
        const { calls, service } = yield* adapter(modelAt(directory))
        const embedder = yield* space(service)
        yield* Effect.promise(() => fs.rm(graph))
        const exit = yield* Effect.exit(embedder.embed(["one document"], "document"))
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false)
        expect(failure(exit)?.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
        expect(calls).toEqual([])
        expect(yield* service.resolve).toEqual({
          unavailable: `local embedding model snapshot ${directory} is missing onnx/model_int8.onnx`,
        })

        yield* write(directory, { "onnx/model_int8.onnx": SNAPSHOT["onnx/model_int8.onnx"] })
        const restored = yield* space(service)
        expect(yield* restored.embed(["one document"], "document")).toHaveLength(1)
        expect(calls).toHaveLength(1)
      }),
  )
})


const protoVarint = (value: number) => {
  const bytes: number[] = []
  let rest = value
  do {
    const byte = rest % 128
    rest = Math.floor(rest / 128)
    bytes.push(rest > 0 ? byte + 128 : byte)
  } while (rest > 0)
  return Buffer.from(bytes)
}
const protoBytes = (field: number, value: Buffer | string) => {
  const bytes = typeof value === "string" ? Buffer.from(value) : value
  return Buffer.concat([protoVarint(field * 8 + 2), protoVarint(bytes.length), bytes])
}
const graphWithExternal = (location: string) =>
  protoBytes(
    7,
    protoBytes(
      5,
      Buffer.concat([
        protoBytes(13, Buffer.concat([protoBytes(1, "location"), protoBytes(2, location)])),
        Buffer.concat([protoVarint(14 * 8), protoVarint(1)]),
      ]),
    ),
  )

describe("RepoSearchEmbedding external data and ancestor links", () => {
  it.live("fingerprints declared non-standard external companions, not unused siblings (#3234)", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, {
        "tokenizer.json": SNAPSHOT["tokenizer.json"],
        "onnx/weights.bin": "weights-v1",
        "onnx/model_fp16.onnx": "unused-variant",
      })
      yield* Effect.promise(() => fs.writeFile(path.join(directory, "onnx/model_int8.onnx"), graphWithExternal("weights.bin")))
      const { service } = yield* adapter(modelAt(directory))
      const original = (yield* space(service)).space

      yield* replace(path.join(directory, "onnx/model_fp16.onnx"), "unused-variant-v2")
      expect((yield* space(service)).space).toBe(original)

      yield* replace(path.join(directory, "onnx/weights.bin"), "weights-v2")
      expect((yield* space(service)).space).not.toBe(original)

      yield* Effect.promise(() => fs.rm(path.join(directory, "onnx/weights.bin")))
      expect(yield* service.resolve).toEqual({
        unavailable: `local embedding model snapshot ${directory} is missing onnx/weights.bin`,
      })
    }),
  )

  it.live("refuses an external-data location escaping the snapshot (#3234)", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, { "tokenizer.json": SNAPSHOT["tokenizer.json"] })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(directory, "onnx"), { recursive: true })
        await fs.writeFile(path.join(directory, "onnx/model_int8.onnx"), graphWithExternal("../weights.bin"))
      })
      const { calls, service } = yield* adapter(modelAt(directory))
      expect(yield* service.resolve).toEqual({
        unavailable:
          "local embedding model snapshot has an unsupported external-data location: ../weights.bin",
      })
      expect(calls).toEqual([])
    }),
  )

  it.live("refuses an external-data location naming a directory, not a file (#3233)", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, { "tokenizer.json": SNAPSHOT["tokenizer.json"] })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(directory, "onnx"), { recursive: true })
        await fs.writeFile(path.join(directory, "onnx/model_int8.onnx"), graphWithExternal("."))
      })
      const { calls, service } = yield* adapter(modelAt(directory))
      expect(yield* service.resolve).toEqual({
        unavailable: "local embedding model snapshot has an unsupported external-data location: .",
      })
      expect(calls).toEqual([])
    }),
  )

  it.live("refuses a prepared embedder when an ancestor link is swapped A->B->A (#3233)", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const directory = yield* temp
      yield* write(directory, {
        "real-a/b/model.onnx": SNAPSHOT["onnx/model_int8.onnx"],
        "real-b/b/model.onnx": "graph-bytes-other",
        "linked/tokenizer.json": SNAPSHOT["tokenizer.json"],
      })
      yield* Effect.promise(() => fs.symlink(path.join(directory, "real-a"), path.join(directory, "linked/a")))
      const model = modelAt(path.join(directory, "linked"))
      const { calls, service } = yield* adapter({
        ...model,
        backend: { ...model.backend, onnxFile: "a/b/model.onnx" },
      })
      const embedder = yield* space(service)
      yield* Effect.promise(async () => {
        const ancestor = path.join(directory, "linked/a")
        await fs.rm(ancestor)
        await fs.symlink(path.join(directory, "real-b"), ancestor)
        await fs.rm(ancestor)
        await fs.symlink(path.join(directory, "real-a"), ancestor)
      })
      const refused = yield* embedder.embed(["one document"], "document").pipe(Effect.flip)
      expect(refused.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      expect(calls).toEqual([])
    }),
  )

  it.live("refuses a prepared embedder when a chain link is swapped A->B->A (#3233)", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const directory = yield* temp
      yield* write(directory, {
        "real-a/model.onnx": SNAPSHOT["onnx/model_int8.onnx"],
        "real-b/model.onnx": "graph-bytes-other",
        "linked/tokenizer.json": SNAPSHOT["tokenizer.json"],
      })
      yield* Effect.promise(async () => {
        // The graph link names store/current, itself a link: swapping
        // `current` A->B->A leaves the graph link, its ancestors and the
        // canonical target identical at both boundaries.
        await fs.mkdir(path.join(directory, "store"), { recursive: true })
        await fs.mkdir(path.join(directory, "linked/onnx"), { recursive: true })
        await fs.symlink(path.join(directory, "real-a"), path.join(directory, "store/current"))
        await fs.symlink(
          path.join(directory, "store/current/model.onnx"),
          path.join(directory, "linked/onnx/model_int8.onnx"),
        )
      })
      const { calls, service } = yield* adapter(modelAt(path.join(directory, "linked")))
      const embedder = yield* space(service)
      yield* Effect.promise(async () => {
        const current = path.join(directory, "store/current")
        await fs.rm(current)
        await fs.symlink(path.join(directory, "real-b"), current)
        await fs.rm(current)
        await fs.symlink(path.join(directory, "real-a"), current)
      })
      const refused = yield* embedder.embed(["one document"], "document").pipe(Effect.flip)
      expect(refused.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      expect(calls).toEqual([])
    }),
  )

  it.live("hashes a snapshot file only through a descriptor pinned to the observed identity (#3233)", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, { "model.onnx": "graph-bytes-v1" })
      const file = path.join(directory, "model.onnx")
      const stat = yield* Effect.promise(() => fs.stat(file, { bigint: true }))
      const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      const digest = yield* Effect.promise(() => RepoSearchEmbedding.sha256SnapshotFile(file, identity))
      expect(digest).toMatch(/^[0-9a-f]{64}$/)
      // A descriptor opened on a different object than the one observed —
      // the A->B swap the path-based hash would have read — refuses instead
      // of digesting the wrong bytes under the observed identity.
      const refused = yield* Effect.promise(() =>
        RepoSearchEmbedding.sha256SnapshotFile(file, "0:0:0:0:0").then(
          () => undefined,
          (error: Error) => error,
        ),
      )
      expect(refused?.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
      // The declared-companion read is pinned the same way: B's external
      // set must not be fingerprinted under A's observed identity.
      expect(yield* Effect.promise(() => RepoSearchEmbedding.declaredExternalFiles(file, "model.onnx", identity))).toEqual({ names: [] })
      // Directory spellings beyond "." itself are unsupported, not missing
      // companion files (#3233).
      for (const location of ["sub/.", "weights.bin/"]) {
        yield* Effect.promise(() => fs.writeFile(file, graphWithExternal(location)))
        const stat = yield* Effect.promise(() => fs.stat(file, { bigint: true }))
        const current = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
        expect(
          yield* Effect.promise(() => RepoSearchEmbedding.declaredExternalFiles(file, "model.onnx", current)),
        ).toEqual({
          unsupported: `local embedding model snapshot has an unsupported external-data location: ${location}`,
        })
      }
      // An external-data entry that is not valid UTF-8 is unsupported
      // layout, not a mangled filename fingerprinting the wrong file (#3233).
      yield* Effect.promise(() =>
        fs.writeFile(
          file,
          protoBytes(
            7,
            protoBytes(
              5,
              Buffer.concat([
                protoBytes(13, Buffer.concat([protoBytes(1, "location"), protoBytes(2, Buffer.from([0xff, 0xfe]))])),
                Buffer.concat([protoVarint(14 * 8), protoVarint(1)]),
              ]),
            ),
          ),
        ),
      )
      const utf8Stat = yield* Effect.promise(() => fs.stat(file, { bigint: true }))
      const utf8Identity = `${utf8Stat.dev}:${utf8Stat.ino}:${utf8Stat.size}:${utf8Stat.mtimeNs}:${utf8Stat.ctimeNs}`
      expect(
        yield* Effect.promise(() => RepoSearchEmbedding.declaredExternalFiles(file, "model.onnx", utf8Identity)),
      ).toEqual({
        unsupported:
          "local embedding model snapshot has an unsupported external-data layout: external-data entry is not valid UTF-8",
      })
      // A tensor declaring two location entries is ambiguous: unsupported
      // layout, not last-wins fingerprinting of one companion (#3233).
      yield* Effect.promise(() =>
        fs.writeFile(
          file,
          protoBytes(
            7,
            protoBytes(
              5,
              Buffer.concat([
                protoBytes(13, Buffer.concat([protoBytes(1, "location"), protoBytes(2, "a.bin")])),
                protoBytes(13, Buffer.concat([protoBytes(1, "location"), protoBytes(2, "b.bin")])),
                Buffer.concat([protoVarint(14 * 8), protoVarint(1)]),
              ]),
            ),
          ),
        ),
      )
      const dupStat = yield* Effect.promise(() => fs.stat(file, { bigint: true }))
      const dupIdentity = `${dupStat.dev}:${dupStat.ino}:${dupStat.size}:${dupStat.mtimeNs}:${dupStat.ctimeNs}`
      expect(
        yield* Effect.promise(() => RepoSearchEmbedding.declaredExternalFiles(file, "model.onnx", dupIdentity)),
      ).toEqual({
        unsupported:
          "local embedding model snapshot has an unsupported external-data layout: external tensor declares multiple locations",
      })
      const swapped = yield* Effect.promise(() =>
        RepoSearchEmbedding.declaredExternalFiles(file, "model.onnx", "0:0:0:0:0").then(
          () => undefined,
          (error: Error) => error,
        ),
      )
      expect(swapped?.message).toStartWith(RepoSearchEmbedding.SNAPSHOT_CHANGED)
    }),
  )
})
