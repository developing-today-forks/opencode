export * as RepoSearchEmbedding from "./repo-search-embedding.js"

import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Embeddings } from "./embeddings.js"
import { resolveSnapshotDir } from "./embeddings-native.js"
import { RepoSearchChunk } from "./repo-search/chunk.js"
import type { RepoSearchStore } from "./repo-search/store.js"

/** Arctic Embed m v2.0 at its native width; the index never mixes widths. */
export const DIMENSIONS = 768
/** Arctic retrieval queries carry this exact prefix; corpus documents are embedded as raw chunk text. */
export const QUERY_PREFIX = "query: "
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
 * Adapts the shared Embeddings broker to the index. The space identity is the model ref, a digest of the
 * tokenizer and graph files, the width, the chunker version and the preprocessing version, and it is also the
 * broker's worker identity: a replaced snapshot at the same path becomes a new space and a reloaded worker.
 */
export const layer = (model: Embeddings.EmbeddingModel | undefined = Embeddings.DEFAULT_EMBEDDING_MODEL) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const embeddings = yield* Embeddings.Service
      // Each canonical file's last digest and the identity it was computed for; an unchanged file is not hashed again.
      const digests = new Map<string, { readonly identity: string; readonly digest: string }>()

      const resolve = Effect.gen(function* () {
        if (!model) return { unavailable: "no local embedding model is registered" } satisfies Resolved
        const directory = yield* Effect.try({
          try: () => resolveSnapshotDir(model.backend),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result)
        if (directory._tag === "Failure")
          return { unavailable: `local embedding model unavailable: ${directory.failure}` } satisfies Resolved
        const fingerprint = yield* Effect.tryPromise({
          try: () => fingerprintSnapshot(directory.success, model.backend.onnxFile ?? DEFAULT_GRAPH, digests),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result)
        if (fingerprint._tag === "Failure")
          return { unavailable: `local embedding model snapshot unreadable: ${fingerprint.failure}` } satisfies Resolved
        if (typeof fingerprint.success !== "string") return fingerprint.success
        const space = [
          model.ref,
          `snapshot=${fingerprint.success}`,
          `dimensions=${DIMENSIONS}`,
          `chunker=${RepoSearchChunk.VERSION}`,
          PREPROCESSING,
        ].join("|")
        const embedder: RepoSearchStore.Embedder = {
          space,
          dimensions: DIMENSIONS,
          embed: (inputs, purpose) =>
            embeddings
              .embed({
                model,
                inputs: purpose === "query" ? inputs.map((input) => `${QUERY_PREFIX}${input}`) : inputs,
                dimensions: DIMENSIONS,
                priority: purpose === "query" ? "interactive" : "background",
                identity: space,
              })
              .pipe(
                Effect.map((result) => result.vectors),
                Effect.mapError((error) => ({ message: error.message })),
              ),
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
async function fingerprintSnapshot(
  directory: string,
  graph: string,
  digests: Map<string, { readonly identity: string; readonly digest: string }>,
) {
  const required = ["tokenizer.json", graph]
  const optional = ["tokenizer_config.json", `${graph}_data`]
  const entries = await Promise.all(
    [...required, ...optional].map(async (name) => {
      const file = path.join(directory, name)
      const real = await fs.realpath(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
        throw error
      })
      if (!real) return { name, digest: undefined }
      const stat = await fs.stat(real, { bigint: true })
      if (!stat.isFile()) return { name, digest: undefined }
      const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      const cached = digests.get(real)
      if (cached?.identity === identity) return { name, digest: cached.digest }
      const digest = await sha256File(real)
      digests.set(real, { identity, digest })
      return { name, digest }
    }),
  )
  const missing = entries.filter((entry) => required.includes(entry.name) && entry.digest === undefined)
  if (missing.length > 0)
    return {
      unavailable: `local embedding model snapshot ${directory} is missing ${missing.map((entry) => entry.name).join(", ")}`,
    } satisfies Resolved
  return createHash("sha256")
    .update(JSON.stringify(entries.map((entry) => [entry.name, entry.digest ?? null])))
    .digest("hex")
}

const sha256File = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256")
    createReadStream(file)
      .on("data", (piece) => hash.update(piece))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")))
  })
