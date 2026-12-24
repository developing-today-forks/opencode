export * as RepoSearchEmbedding from "./repo-search-embedding.js"

import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Semaphore } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Embeddings } from "./embeddings.js"
import { resolveSnapshotDir } from "./embeddings-native.js"
import { RepoSearchChunk } from "./repo-search/chunk.js"
import type { RepoSearchStore } from "./repo-search/store.js"

/** Arctic Embed m v2.0 at its native width; the index never mixes widths. */
export const DIMENSIONS = 768
/** Arctic retrieval queries carry this exact prefix; corpus documents are embedded as raw chunk text. */
export const QUERY_PREFIX = "query: "
/** Starts the error of a call refused because the snapshot changed after it was fingerprinted. */
export const SNAPSHOT_CHANGED = "local embedding model snapshot changed"
// Part of every vector-space identity: changing how inputs are prepared must never reuse old vectors.
const PREPROCESSING = "documents=raw;queries=query-prefix;v1"
const DEFAULT_GRAPH = "onnx/model_int8.onnx"

export type Resolved =
  | { readonly embedder: RepoSearchStore.Embedder }
  /** Why ranking is lexical only. There is no hosted, downloaded or fabricated fallback. */
  | { readonly unavailable: string }

export interface Interface {
  /** The current local vector space, fingerprinted from the snapshot files the native loader reads. */
  readonly resolve: Effect.Effect<Resolved>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/RepoSearchEmbedding") {}

/**
 * Adapts the shared Embeddings broker to the index.
 *
 * The vector space is the model ref, a content digest of the files the native loader reads, the width, the chunker
 * version and the preprocessing version: identical bytes give the same space, so restored files reuse vectors.
 * Each prepared embedder is pinned to the canonical snapshot directory it fingerprinted (later environment changes
 * cannot redirect it) and to the file identities it saw. A call is refused, and its output discarded, when those
 * identities differ before or after inference. The broker's worker identity adds that file generation to the
 * space, so a worker loaded from different files at the same path is never reused.
 */
export const layer = (model: Embeddings.EmbeddingModel | undefined = Embeddings.DEFAULT_EMBEDDING_MODEL) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const embeddings = yield* Embeddings.Service
      // Each canonical file's last digest and the identity it was computed for; an unchanged file is not hashed again.
      const digests = new Map<string, { readonly identity: string; readonly digest: string }>()
      // A first search and a background drain must not hash a large graph twice at once.
      const preparing = Semaphore.makeUnsafe(1)

      const resolve = Effect.gen(function* () {
        if (process.env.OPENCODE_NODE_BUNDLE === "1")
          return {
            unavailable:
              "native-onnx embeddings are unsupported in the Node bundle; use the Bun build for native embeddings",
          } satisfies Resolved
        if (!model) return { unavailable: "no local embedding model is registered" } satisfies Resolved
        const configured = yield* Effect.try({
          try: () => resolveSnapshotDir(model.backend),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result)
        if (configured._tag === "Failure")
          return { unavailable: `local embedding model unavailable: ${configured.failure}` } satisfies Resolved
        const graph = model.backend.onnxFile ?? DEFAULT_GRAPH
        const prepared = yield* preparing
          .withPermit(
            Effect.tryPromise({
              try: () => prepare(configured.success, graph, digests),
              catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
            }),
          )
          .pipe(Effect.result)
        if (prepared._tag === "Failure")
          return { unavailable: `local embedding model snapshot unreadable: ${prepared.failure}` } satisfies Resolved
        if ("unavailable" in prepared.success) return prepared.success
        const snapshot = prepared.success
        const space = [
          model.ref,
          `snapshot=${snapshot.digest}`,
          `dimensions=${DIMENSIONS}`,
          `chunker=${RepoSearchChunk.VERSION}`,
          PREPROCESSING,
        ].join("|")
        const pinned: Embeddings.EmbeddingModel = {
          ...model,
          backend: { ...model.backend, snapshotEnv: undefined, snapshotDir: snapshot.directory, onnxFile: graph },
        }
        const unchanged = Effect.tryPromise({
          try: () => currentGeneration(snapshot.directory, graph),
          // A package can disappear or become unreadable between resolution and either inference boundary.
          // Keep this expected filesystem failure typed, so it pauses a drain rather than killing its worker.
          catch: (cause) => ({
            message: `${SNAPSHOT_CHANGED} at ${snapshot.directory}: ${cause instanceof Error ? cause.message : String(cause)}; it is fingerprinted again`,
          }),
        }).pipe(
          Effect.flatMap((current) =>
            current === snapshot.generation
              ? Effect.void
              : Effect.fail({ message: `${SNAPSHOT_CHANGED} at ${snapshot.directory}; it is fingerprinted again` }),
          ),
        )
        const embedder: RepoSearchStore.Embedder = {
          space,
          dimensions: DIMENSIONS,
          embed: (inputs, purpose) =>
            Effect.gen(function* () {
              yield* unchanged
              const result = yield* embeddings
                .embed({
                  model: pinned,
                  inputs: purpose === "query" ? inputs.map((input) => `${QUERY_PREFIX}${input}`) : inputs,
                  dimensions: DIMENSIONS,
                  priority: purpose === "query" ? "interactive" : "background",
                  identity: `${space}|generation=${hash(snapshot.generation)}`,
                })
                .pipe(Effect.mapError((error) => ({ message: error.message })))
              // Files replaced while the worker loaded or ran: these vectors may not belong to this space.
              yield* unchanged
              return result.vectors
            }),
        }
        return { embedder } satisfies Resolved
      })

      return Service.of({ resolve })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  // The broker behind Embeddings is process-global; this adapter adds no second worker or queue.
  layer: layer().pipe(Layer.provide(Embeddings.layer)),
  deps: [],
})

/** Files `loadModel` in embeddings-native.ts reads: the tokenizer files transformers.js loads and the ONNX graph. */
const files = (graph: string) => ({
  required: ["tokenizer.json", graph],
  optional: ["tokenizer_config.json", `${graph}_data`],
})

/** Each loaded file's canonical path and object identity, or its absence. */
async function observe(directory: string, graph: string) {
  const names = files(graph)
  return Promise.all(
    [...names.required, ...names.optional].map(async (name) => {
      const logical = path.join(directory, name)
      // The loader opens the logical path, so the generation also names the
      // logical object and its parent directory, not only the canonical
      // target: a link swapped A->B->A during inference replaces the link
      // object (and usually its ctime), so the boundary check sees a new
      // generation even though the canonical target is A again (#3233).
      // Remaining limit: a swap that also restores the exact link object
      // identity and timestamps is indistinguishable at this layer.
      const logicalIdentity = await identityOf(logical)
      const parentIdentity = await identityOf(path.dirname(logical))
      const real = await fs.realpath(logical).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
        throw error
      })
      const stat = real
        ? await fs.stat(real, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
            throw error
          })
        : undefined
      if (!real || !stat?.isFile()) return { name, logicalIdentity, parentIdentity }
      return {
        name,
        real,
        identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
        logicalIdentity,
        parentIdentity,
      }
    }),
  )
}

/** One string naming a file generation: equal only while every loaded file is the same object, unmodified. */
const generationOf = (observed: Awaited<ReturnType<typeof observe>>) =>
  JSON.stringify(
    observed.map((entry) => [
      entry.name,
      entry.real ?? null,
      entry.identity ?? null,
      entry.logicalIdentity ?? null,
      entry.parentIdentity ?? null,
    ]),
  )

/** lstat identity of a path itself (a link, not its target), plus the link text for symlinks. */
async function identityOf(target: string) {
  const stat = await fs.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
    throw error
  })
  if (!stat) return undefined
  const link = stat.isSymbolicLink() ? await fs.readlink(target).catch(() => undefined) : undefined
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${link ?? ""}`
}

const currentGeneration = (directory: string, graph: string) => observe(directory, graph).then(generationOf)

type Prepared =
  | { readonly unavailable: string }
  | { readonly directory: string; readonly generation: string; readonly digest: string }

async function prepare(
  configured: string,
  graph: string,
  digests: Map<string, { readonly identity: string; readonly digest: string }>,
): Promise<Prepared> {
  const directory = await fs.realpath(configured).catch(() => path.resolve(configured))
  const observed = await observe(directory, graph)
  const missing = observed.filter((entry) => files(graph).required.includes(entry.name) && !entry.real)
  if (missing.length > 0)
    return {
      unavailable: `local embedding model snapshot ${configured} is missing ${missing.map((entry) => entry.name).join(", ")}`,
    }
  const contents = await Promise.all(
    observed.map(async (entry) => {
      if (!entry.real || !entry.identity) return [entry.name, null]
      const cached = digests.get(entry.real)
      if (cached?.identity === entry.identity) return [entry.name, cached.digest]
      const digest = await sha256File(entry.real)
      digests.set(entry.real, { identity: entry.identity, digest })
      return [entry.name, digest]
    }),
  )
  const generation = generationOf(observed)
  // A file replaced while it was read has no trustworthy digest; the next resolve fingerprints it again.
  if ((await currentGeneration(directory, graph)) !== generation) {
    for (const entry of observed) if (entry.real) digests.delete(entry.real)
    return { unavailable: `${SNAPSHOT_CHANGED} while it was fingerprinted` }
  }
  return { directory, generation, digest: hash(JSON.stringify(contents)) }
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex")

const sha256File = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const digest = createHash("sha256")
    createReadStream(file)
      .on("data", (piece) => digest.update(piece))
      .on("error", reject)
      .on("end", () => resolve(digest.digest("hex")))
  })
