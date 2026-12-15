import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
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

      // Same path and the same size: only the content differs.
      yield* write(directory, { "onnx/model_int8.onnx": "graph-bytes-v2" })
      const graph = (yield* space(service)).space
      expect(graph).not.toBe(original)

      yield* write(directory, { "tokenizer_config.json": '{"model_max_length":4096}' })
      const tokenizer = (yield* space(service)).space
      expect(new Set([original, graph, tokenizer]).size).toBe(3)

      // External weights beside the graph are loaded too.
      yield* write(directory, { "onnx/model_int8.onnx_data": "weights" })
      expect((yield* space(service)).space).not.toBe(tokenizer)

      // Restoring the original bytes restores the original space: the identity is content, not time.
      yield* Effect.promise(() => fs.rm(path.join(directory, "onnx/model_int8.onnx_data")))
      yield* write(directory, SNAPSHOT)
      expect((yield* space(service)).space).toBe(original)
    }),
  )

  it.live("reuses a restored space's vectors but never a worker loaded from an intervening generation", () =>
    Effect.gen(function* () {
      const directory = yield* temp
      yield* write(directory, SNAPSHOT)
      const { calls, service } = yield* adapter(modelAt(directory))
      const first = yield* space(service)
      yield* first.embed(["text"], "document")
      yield* write(directory, { "onnx/model_int8.onnx": "graph-bytes-v2" })
      yield* (yield* space(service)).embed(["text"], "document")
      yield* write(directory, SNAPSHOT)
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
      yield* write(directory, { "onnx/model_int8.onnx": "graph-bytes-v2" })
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
        fs.writeFile(path.join(directory, "onnx/model_int8.onnx"), "graph-bytes-v2"),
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
})
