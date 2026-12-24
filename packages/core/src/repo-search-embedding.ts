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
          try: () => currentGeneration(snapshot.directory, graph, snapshot.external),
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

/**
 * Files `loadModel` in embeddings-native.ts reads: the tokenizer files transformers.js loads and the ONNX graph.
 * Declared ONNX external-data companions (#3234) are enumerated from the graph itself in `prepare` and added to
 * this set; unused sibling variants in the snapshot are never hashed.
 */
const files = (graph: string) => ({
  required: ["tokenizer.json", graph],
  optional: ["tokenizer_config.json", `${graph}_data`],
})

/** Each loaded file's canonical path and object identity, or its absence. */
async function observe(directory: string, graph: string, external: readonly string[] = []) {
  const names = files(graph)
  return Promise.all(
    [...new Set([...names.required, ...names.optional, ...external])].map(async (name) => {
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
      // Every intermediate directory object between the snapshot root and the
      // file, not only the immediate parent: swapping an ancestor link
      // A->B->A leaves the parent, logical file and canonical target looking
      // identical, but replaces the ancestor link object (#3233).
      const parent = path.posix.dirname(name.split(path.sep).join("/"))
      const prefixes =
        parent === "."
          ? []
          : parent
              .split("/")
              .map((_, index, parts) => parts.slice(0, index + 1).join("/"))
      const ancestorIdentities = await Promise.all([
        identityOf(directory),
        ...prefixes.map((prefix) => identityOf(path.join(directory, prefix))),
      ])
      // Every link object on the resolution chain from the logical path to
      // its target, including intermediate links the canonical path no
      // longer names (store/current -> real-a): swapping one A->B->A leaves
      // the logical link, its ancestors and the canonical target identical
      // at both boundaries, but replaces that chain link object (#3233).
      const chainIdentities = await chainIdentitiesOf(logical)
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
      if (!real || !stat?.isFile())
        return { name, logicalIdentity, parentIdentity, ancestorIdentities, chainIdentities }
      return {
        name,
        real,
        identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
        logicalIdentity,
        parentIdentity,
        ancestorIdentities,
        chainIdentities,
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
      entry.ancestorIdentities.map((identity) => identity ?? null),
      entry.chainIdentities,
    ]),
  )

/**
 * Identity of every symlink object traversed resolving `logical`, in
 * traversal order, each prefixed by its path. Intermediate directory links
 * in a hop's target (the `current` in `store/current/model.onnx`) are
 * visited as their own hops: the walk re-enters each path component, so a
 * swapped intermediate link changes the recorded object even when the
 * final canonical target is restored. Bounded like the kernel's symlink
 * limit; a loop or missing hop ends the walk (realpath already failed).
 */
async function chainIdentitiesOf(logical: string): Promise<string[]> {
  const identities: string[] = []
  const seen = new Set<string>()
  let current = logical
  for (let hop = 0; hop < 40; hop++) {
    // Visit each component of the current path: a component that is itself
    // a link redirects the rest of the path, so resolve it and restart.
    const parts = current.split(path.sep)
    let redirected: string | undefined
    for (let index = 1; index <= parts.length; index++) {
      const prefix = parts.slice(0, index).join(path.sep) || path.sep
      const stat = await fs.lstat(prefix, { bigint: true }).catch(() => undefined)
      if (!stat?.isSymbolicLink()) continue
      const identity = await identityOf(prefix)
      const key = `${prefix}=${identity ?? ""}`
      if (!seen.has(key)) {
        seen.add(key)
        identities.push(key)
      }
      const target = await fs.readlink(prefix).catch(() => undefined)
      if (target === undefined) return identities
      const rest = parts.slice(index)
      redirected = path.join(path.resolve(path.dirname(prefix), target), ...rest)
      break
    }
    if (redirected === undefined || redirected === current) return identities
    current = redirected
  }
  return identities
}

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

const currentGeneration = (directory: string, graph: string, external: readonly string[] = []) =>
  observe(directory, graph, external).then(generationOf)

type Prepared =
  | { readonly unavailable: string }
  | {
      readonly directory: string
      readonly generation: string
      readonly digest: string
      readonly external: readonly string[]
    }

async function prepare(
  configured: string,
  graph: string,
  digests: Map<string, { readonly identity: string; readonly digest: string }>,
): Promise<Prepared> {
  const directory = await fs.realpath(configured).catch(() => path.resolve(configured))
  const initial = await observe(directory, graph)
  const missing = initial.filter((entry) => files(graph).required.includes(entry.name) && !entry.real)
  if (missing.length > 0)
    return {
      unavailable: `local embedding model snapshot ${configured} is missing ${missing.map((entry) => entry.name).join(", ")}`,
    }
  const graphEntry = initial.find((entry) => entry.name === graph)
  const declared =
    graphEntry?.real && graphEntry.identity
      ? await declaredExternalFiles(graphEntry.real, graph, graphEntry.identity).catch((error: unknown) => {
          if (error instanceof Error && error.message.startsWith(SNAPSHOT_CHANGED))
            return { unsupported: `${SNAPSHOT_CHANGED} while it was fingerprinted` }
          throw error
        })
      : { names: [] }
  if ("unsupported" in declared) return { unavailable: declared.unsupported }
  const external = declared.names
  const observed = external.length > 0 ? await observe(directory, graph, external) : initial
  const missingExternal = observed.filter((entry) => external.includes(entry.name) && !entry.real)
  if (missingExternal.length > 0)
    return {
      unavailable: `local embedding model snapshot ${configured} is missing ${missingExternal.map((entry) => entry.name).join(", ")}`,
    }
  const contents = await Promise.all(
    observed.map(async (entry) => {
      if (!entry.real || !entry.identity) return [entry.name, null]
      const cached = digests.get(entry.real)
      if (cached?.identity === entry.identity) return [entry.name, cached.digest]
      const digest = await sha256SnapshotFile(entry.real, entry.identity)
      digests.set(entry.real, { identity: entry.identity, digest })
      return [entry.name, digest]
    }),
  )
  const generation = generationOf(observed)
  // A file replaced while it was read has no trustworthy digest; the next resolve fingerprints it again.
  if ((await currentGeneration(directory, graph, external)) !== generation) {
    for (const entry of observed) if (entry.real) digests.delete(entry.real)
    return { unavailable: `${SNAPSHOT_CHANGED} while it was fingerprinted` }
  }
  return { directory, generation, digest: hash(JSON.stringify(contents)), external }
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex")

/**
 * Hashes a snapshot file through an open descriptor pinned to the observed
 * object (#3233): the path is opened once, the descriptor is fstat-checked
 * against the observed identity before and after reading, and bytes come
 * from that descriptor — a path swapped A->B->A while hashing can no longer
 * poison the digest cache with B's bytes under A's identity, and an in-place
 * mutation during the read (ctime moves even if mtime is restored) refuses
 * instead of digesting a torn file.
 */
export async function sha256SnapshotFile(file: string, expectedIdentity: string): Promise<string> {
  const handle = await fs.open(file, "r")
  try {
    const identity = async () => {
      const stat = await handle.stat({ bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    }
    if ((await identity()) !== expectedIdentity)
      throw new Error(`${SNAPSHOT_CHANGED} while it was fingerprinted: ${file}`)
    const digest = createHash("sha256")
    for await (const piece of createReadStream(file, { fd: handle.fd, autoClose: false })) digest.update(piece)
    if ((await identity()) !== expectedIdentity)
      throw new Error(`${SNAPSHOT_CHANGED} while it was fingerprinted: ${file}`)
    return digest.digest("hex")
  } finally {
    await handle.close()
  }
}

class UnsupportedExternalLayout extends Error {}

/**
 * Snapshot-relative files the graph declares as external tensor data (#3234).
 * Locations are relative to the graph's directory, as ONNX specifies. Only
 * declared companions are fingerprinted: unused sibling variants are not
 * read, and a location escaping the snapshot is refused rather than followed.
 * A graph that does not parse as protobuf keeps the legacy file set (the
 * native loader will refuse it on its own); a parseable graph declaring an
 * unsupported layout is unavailable instead of silently under-fingerprinted.
 */
export async function declaredExternalFiles(
  file: string,
  graph: string,
  expectedIdentity: string,
): Promise<{ readonly names: readonly string[] } | { readonly unsupported: string }> {
  const locations = await externalLocations(file, expectedIdentity).catch((error: unknown) => {
    // A graph swapped after it was observed is not a parse failure to shrug
    // off as "no companions": its declared set belongs to another object.
    if (error instanceof Error && error.message.startsWith(SNAPSHOT_CHANGED)) throw error
    return error instanceof UnsupportedExternalLayout ? error : undefined
  })
  if (locations instanceof UnsupportedExternalLayout)
    return { unsupported: `local embedding model snapshot has an unsupported external-data layout: ${locations.message}` }
  if (!locations) return { names: [] }
  const known = new Set([...files(graph).required, ...files(graph).optional])
  const names = new Set<string>()
  for (const location of locations) {
    if (
      !location ||
      location.includes("^@") ||
      location.includes("\\") ||
      location.startsWith("/") ||
      /^[A-Za-z]:/.test(location) ||
      // A trailing slash or final "." segment names a directory, not a
      // companion file: unsupported, not a missing file (#3233).
      location.endsWith("/") ||
      location.split("/").at(-1) === "." ||
      location.split("/").includes("..")
    )
      return {
        unsupported: `local embedding model snapshot has an unsupported external-data location: ${location}`,
      }
    const name = path.posix.normalize(path.posix.join(path.posix.dirname(graph), location))
    // A location naming the graph's own directory (".", "./", "sub/.."-free
    // spellings) is not a companion file: refuse it as unsupported instead
    // of reporting the directory as a missing file (#3233).
    if (name === ".." || name.startsWith("../") || name === "." || name === path.posix.dirname(graph))
      return {
        unsupported: `local embedding model snapshot has an unsupported external-data location: ${location}`,
      }
    if (!known.has(name)) names.add(name)
  }
  return { names: [...names].toSorted() }
}

type ProtoContext = "model" | "function" | "graph" | "node" | "attribute" | "sparse" | "tensor" | "entry"

const protoChild = (context: ProtoContext, field: number): ProtoContext | undefined => {
  if (context === "model") return field === 7 ? "graph" : field === 25 ? "function" : undefined
  if (context === "function") return field === 7 ? "node" : field === 11 ? "attribute" : undefined
  if (context === "graph") return field === 1 ? "node" : field === 5 ? "tensor" : field === 15 ? "sparse" : undefined
  if (context === "node") return field === 5 ? "attribute" : undefined
  if (context === "attribute")
    return field === 5 || field === 10
      ? "tensor"
      : field === 6 || field === 11
        ? "graph"
        : field === 22 || field === 23
          ? "sparse"
          : undefined
  if (context === "sparse") return field === 1 || field === 2 ? "tensor" : undefined
  if (context === "tensor") return field === 13 ? "entry" : undefined
  return undefined
}

/**
 * External-data `location` values declared anywhere a TensorProto can live in
 * the model (initializers, sparse initializers, node/function attributes and
 * subgraphs). This is a bounded protobuf field walk over positioned reads:
 * raw tensor bytes are skipped by offset, never buffered or hashed here.
 */
async function externalLocations(file: string, expectedIdentity: string): Promise<readonly string[]> {
  const handle = await fs.open(file, "r")
  const locations: string[] = []
  const budget = { fields: 0 }
  try {
    // Read through the descriptor pinned to the observed graph object, as
    // hashing does (#3233): a path swapped A->B->A must not let B's declared
    // companions be fingerprinted under A's generation.
    const identity = async () => {
      const stat = await handle.stat({ bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    }
    if ((await identity()) !== expectedIdentity)
      throw new Error(`${SNAPSHOT_CHANGED} while it was fingerprinted: ${file}`)
    const { size } = await handle.stat()
    await collectExternal(handle, 0, size, "model", locations, budget, 0)
    if ((await identity()) !== expectedIdentity)
      throw new Error(`${SNAPSHOT_CHANGED} while it was fingerprinted: ${file}`)
    return locations
  } finally {
    await handle.close()
  }
}

async function collectExternal(
  handle: Awaited<ReturnType<typeof fs.open>>,
  start: number,
  end: number,
  context: ProtoContext,
  locations: string[],
  budget: { fields: number },
  depth: number,
): Promise<void> {
  if (depth > 32) throw new UnsupportedExternalLayout("graph nesting is too deep to fingerprint")
  let location: string | undefined
  let seenLocation = false
  let dataLocation: number | undefined
  let offset = start
  while (offset < end) {
    if (++budget.fields > 2_000_000) throw new UnsupportedExternalLayout("graph has too many fields to fingerprint")
    const tag = await readVarint(handle, offset, end)
    offset = tag.next
    const field = Math.floor(tag.value / 8)
    const wire = tag.value % 8
    if (field === 0) throw new Error("invalid protobuf field")
    if (wire === 0) {
      const value = await readVarint(handle, offset, end)
      offset = value.next
      if (context === "tensor" && field === 14) dataLocation = value.value
      continue
    }
    if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4
      if (offset > end) throw new Error("truncated protobuf field")
      continue
    }
    if (wire !== 2) throw new Error(`unsupported protobuf wire type ${wire}`)
    const length = await readVarint(handle, offset, end)
    offset = length.next
    const fieldEnd = offset + length.value
    if (fieldEnd > end) throw new Error("truncated protobuf field")
    const child = protoChild(context, field)
    if (child === "entry") {
      const entry = await readEntry(handle, offset, fieldEnd, budget)
      if (entry.key === "location") {
        // Two location entries are ambiguous: fingerprinting only the last
        // could fingerprint a different companion than the loader reads,
        // so the layout is unsupported rather than last-wins (#3233).
        if (seenLocation) throw new UnsupportedExternalLayout("external tensor declares multiple locations")
        seenLocation = true
        location = entry.value
      }
    } else if (child) {
      await collectExternal(handle, offset, fieldEnd, child, locations, budget, depth + 1)
    }
    offset = fieldEnd
  }
  if (offset !== end) throw new Error("truncated protobuf message")
  if (context === "tensor") {
    if (location !== undefined) locations.push(location)
    else if (dataLocation === 1) throw new UnsupportedExternalLayout("external tensor declares no location")
  }
}

async function readEntry(
  handle: Awaited<ReturnType<typeof fs.open>>,
  start: number,
  end: number,
  budget: { fields: number },
) {
  let key: string | undefined
  let value: string | undefined
  let offset = start
  while (offset < end) {
    if (++budget.fields > 2_000_000) throw new UnsupportedExternalLayout("graph has too many fields to fingerprint")
    const tag = await readVarint(handle, offset, end)
    offset = tag.next
    const field = Math.floor(tag.value / 8)
    const wire = tag.value % 8
    if (wire === 0) {
      offset = (await readVarint(handle, offset, end)).next
      continue
    }
    if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4
      if (offset > end) throw new Error("truncated protobuf field")
      continue
    }
    if (wire !== 2) throw new Error(`unsupported protobuf wire type ${wire}`)
    const length = await readVarint(handle, offset, end)
    offset = length.next
    const fieldEnd = offset + length.value
    if (fieldEnd > end) throw new Error("truncated protobuf field")
    if (field === 1 || field === 2) {
      if (length.value > 4096) throw new UnsupportedExternalLayout("external-data entry is too large")
      const bytes = Buffer.alloc(length.value)
      await handle.read(bytes, 0, length.value, offset)
      // Invalid UTF-8 must not silently mangle into a different filename
      // (U+FFFD substitution) that fingerprints the wrong companion (#3233).
      let decoded: string
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      } catch {
        throw new UnsupportedExternalLayout("external-data entry is not valid UTF-8")
      }
      if (field === 1) key = decoded
      else value = decoded
    }
    offset = fieldEnd
  }
  if (offset !== end) throw new Error("truncated protobuf message")
  return { key, value }
}

async function readVarint(handle: Awaited<ReturnType<typeof fs.open>>, start: number, end: number) {
  let value = 0n
  let shift = 0n
  let offset = start
  while (offset < end && offset - start < 10) {
    const byte = Buffer.alloc(1)
    const { bytesRead } = await handle.read(byte, 0, 1, offset)
    if (bytesRead !== 1) break
    offset++
    value |= BigInt(byte[0] & 0x7f) << shift
    if ((byte[0] & 0x80) === 0) {
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("protobuf value is too large")
      return { value: Number(value), next: offset }
    }
    shift += 7n
  }
  throw new Error("truncated protobuf varint")
}
