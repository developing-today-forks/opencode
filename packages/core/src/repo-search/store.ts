export * as RepoSearchStore from "./store.js"

import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { sqliteLayer } from "#sqlite"
import { Clock, Context, Effect, Layer, Semaphore, Stream } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { RepoSearchChunk } from "./chunk.js"
import { RepoSearchRank } from "./rank.js"
import { RepoSearchSource } from "./source.js"

/** Inputs and UTF-8 text bytes per background embedding call. */
export const BATCH_INPUTS = 8
export const BATCH_BYTES = 16 * 1024
/** A root not searched for this long is removed on the next prune. */
export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const LEXICAL_CHUNKS = 400
const SEMANTIC_FILES = 100
const PAGE = 256

export interface RootRef {
  readonly environment: string
  /** Canonical root path. */
  readonly path: string
}

/** A vector space: model, snapshot and query/document preprocessing identity, plus exact dimensions. */
export interface Space {
  readonly space: string
  readonly dimensions: number
}

/** Test layers inject deterministic vectors; production passes the local Embeddings service, never a fallback. */
export interface Embedder extends Space {
  readonly embed: (
    inputs: ReadonlyArray<string>,
    purpose: "document" | "query",
  ) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, { readonly message: string }>
}

export interface Status {
  readonly scan: "never" | "complete" | "partial"
  readonly scanError?: string
  readonly scannedAt?: number
  /** Files the last scan could not read; their previous content stays searchable. */
  readonly unreadable: number
  readonly files: number
  readonly chunks: number
  /** Chunk counts in the requested vector space. */
  readonly embeddings?: { readonly embedded: number; readonly pending: number; readonly failed: number }
}

export interface ReconcileResult {
  readonly status: Status
  readonly unchanged: number
  readonly hashed: number
  readonly chunked: number
  readonly reused: number
  readonly removed: number
  readonly skipped: number
  readonly unreadable: number
}

export interface EmbedResult {
  readonly status: Status
  readonly batches: number
  readonly inputs: number
  /** Why the drain stopped with work left: admission refusal or an embedding failure. */
  readonly paused?: string
}

export interface Hit {
  readonly path: string
  readonly score: number
  /** Raw channel scores: BM25 (higher is better) and maximum chunk cosine, absent without a vector. */
  readonly lexical: number
  readonly semantic?: number
  readonly startLine: number
  readonly endLine: number
  readonly text: string
}

export interface SearchResult {
  readonly hits: ReadonlyArray<Hit>
  /** `partial-hybrid` means some current chunks have no vector yet; `lexical` used no vectors at all. */
  readonly method: "hybrid" | "partial-hybrid" | "lexical"
  readonly reason?: string
  readonly status: Status
}

export interface PruneResult {
  readonly roots: ReadonlyArray<RootRef>
  readonly documents: number
  readonly chunks: number
  readonly vectors: number
}

export interface Interface {
  /** Name and stat every inventoried file; hash and chunk only changed ones. Sweeps only after a complete inventory. */
  readonly reconcile: (source: RepoSearchSource.Source) => Effect.Effect<ReconcileResult, SqlError>
  /** Embed missing current chunks in bounded batches, committing each batch. Never runs inside a transaction. */
  readonly embed: (input: {
    readonly root: RootRef
    readonly embedder: Embedder
    readonly batches?: number
    /** Checked before each batch; a reason stops the drain and leaves the work pending. */
    readonly pause?: Effect.Effect<string | undefined>
  }) => Effect.Effect<EmbedResult, SqlError>
  readonly search: (input: {
    readonly root: RootRef
    readonly query: string
    readonly limit?: number
    readonly embedder?: Embedder
  }) => Effect.Effect<SearchResult, SqlError>
  readonly status: (root: RootRef, space?: Space) => Effect.Effect<Status, SqlError>
  /** Remove roots unused for RETENTION_MS or confirmed missing, then collect unreferenced rows. */
  readonly prune: (input: {
    readonly state: (root: RootRef) => Effect.Effect<RepoSearchSource.RootState>
  }) => Effect.Effect<PruneResult, SqlError>
}

/** Opens a private index outside the session database; the connection closes with the scope. */
export const open = Effect.fn("RepoSearchStore.open")(function* (filename: string) {
  yield* Effect.promise(() => restrictToOwner(filename))
  const sql = Context.get(yield* Layer.build(sqliteLayer({ filename })), SqlClient)
  yield* sql`PRAGMA synchronous = NORMAL`
  yield* Effect.forEach(SCHEMA, (statement) => sql.unsafe(statement), { discard: true })
  yield* Effect.promise(() => restrictToOwner(filename))
  return make(sql)
})

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS root (
    id INTEGER PRIMARY KEY,
    environment TEXT NOT NULL,
    path TEXT NOT NULL,
    generation INTEGER NOT NULL,
    scan TEXT NOT NULL DEFAULT 'never',
    scan_error TEXT,
    unreadable INTEGER NOT NULL DEFAULT 0,
    scanned_at INTEGER,
    used_at INTEGER NOT NULL,
    UNIQUE (environment, path)
  )`,
  // Content-addressed by chunker version, relative path and file hash: shared by every root holding that file.
  `CREATE TABLE IF NOT EXISTS document (id INTEGER PRIMARY KEY, key BLOB NOT NULL UNIQUE, path TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS chunk (
    id INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL,
    start_byte INTEGER NOT NULL,
    end_byte INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    input BLOB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS chunk_document ON chunk (document_id)`,
  `CREATE INDEX IF NOT EXISTS chunk_input ON chunk (input)`,
  // The only copy of chunk text; its rowid is the chunk id.
  `CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(path, body, tokenize = 'unicode61 remove_diacritics 2')`,
  `CREATE TABLE IF NOT EXISTS file (
    root_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    seen INTEGER NOT NULL,
    PRIMARY KEY (root_id, path)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS file_document ON file (document_id, root_id)`,
  `CREATE TABLE IF NOT EXISTS space (id INTEGER PRIMARY KEY, key TEXT NOT NULL, dimensions INTEGER NOT NULL, UNIQUE (key, dimensions))`,
  // Keyed by the exact embedding input's hash within one vector space.
  `CREATE TABLE IF NOT EXISTS vector (
    id INTEGER PRIMARY KEY,
    space_id INTEGER NOT NULL,
    input BLOB NOT NULL,
    value BLOB NOT NULL,
    UNIQUE (space_id, input)
  )`,
  `CREATE TABLE IF NOT EXISTS vector_failure (
    space_id INTEGER NOT NULL,
    input BLOB NOT NULL,
    message TEXT NOT NULL,
    PRIMARY KEY (space_id, input)
  ) WITHOUT ROWID`,
]

type Root = {
  readonly id: number
  readonly scan: Status["scan"]
  readonly scan_error: string | null
  readonly unreadable: number
  readonly scanned_at: number | null
}

const make = (sql: SqlClient): Interface => {
  // Reconcile and prune both change mappings; the embedding drain only adds vectors and may run beside them.
  const mapping = Semaphore.makeUnsafe(1)
  const draining = Semaphore.makeUnsafe(1)
  const decoder = new TextDecoder()

  const findRoot = (root: RootRef) =>
    sql<Root>`SELECT id, scan, scan_error, unreadable, scanned_at FROM root
      WHERE environment = ${root.environment} AND path = ${root.path}`.pipe(Effect.map((rows) => rows[0]))

  const findSpace = (space: Space) =>
    sql<{ id: number }>`SELECT id FROM space WHERE key = ${space.space} AND dimensions = ${space.dimensions}`.pipe(
      Effect.map((rows) => rows[0]?.id),
    )

  const statusOf = Effect.fnUntraced(function* (root: Root | undefined, space?: Space) {
    if (!root)
      return {
        scan: "never",
        unreadable: 0,
        files: 0,
        chunks: 0,
        ...(space ? { embeddings: { embedded: 0, pending: 0, failed: 0 } } : {}),
      } satisfies Status
    const spaceID = space ? ((yield* findSpace(space)) ?? -1) : -1
    const [counts] = yield* sql<{ files: number; chunks: number; embedded: number | null; failed: number | null }>`
      SELECT
        (SELECT count(*) FROM file WHERE root_id = ${root.id}) AS files,
        count(c.id) AS chunks,
        sum(EXISTS (SELECT 1 FROM vector v WHERE v.space_id = ${spaceID} AND v.input = c.input)) AS embedded,
        sum(EXISTS (SELECT 1 FROM vector_failure x WHERE x.space_id = ${spaceID} AND x.input = c.input)) AS failed
      FROM file f JOIN chunk c ON c.document_id = f.document_id
      WHERE f.root_id = ${root.id}`
    const chunks = counts?.chunks ?? 0
    const embedded = counts?.embedded ?? 0
    const failed = counts?.failed ?? 0
    return {
      scan: root.scan,
      ...(root.scan_error === null ? {} : { scanError: root.scan_error }),
      ...(root.scanned_at === null ? {} : { scannedAt: root.scanned_at }),
      unreadable: root.unreadable,
      files: counts?.files ?? 0,
      chunks,
      ...(space ? { embeddings: { embedded, failed, pending: chunks - embedded - failed } } : {}),
    } satisfies Status
  })

  const status: Interface["status"] = (root, space) =>
    findRoot(root).pipe(Effect.flatMap((row) => statusOf(row, space)))

  // Pass one: hash and check that every chunk is text, storing nothing.
  const inspect = (source: RepoSearchSource.Source, relative: string) =>
    Stream.runFold(
      source.read(relative),
      () => ({ hash: createHash("sha256"), chunker: RepoSearchChunk.make(), textual: true }),
      (state, piece) => {
        state.hash.update(piece)
        state.textual =
          state.textual && state.chunker.push(piece).every((chunk) => RepoSearchChunk.textual(chunk.bytes))
        return state
      },
    ).pipe(
      Effect.map((state) => ({
        digest: state.hash.digest("hex"),
        textual: state.textual && state.chunker.end().every((chunk) => RepoSearchChunk.textual(chunk.bytes)),
      })),
    )

  // Pass two: stream chunks and FTS rows for a new document, then confirm the bytes still match pass one.
  const ingest = (source: RepoSearchSource.Source, relative: string, key: Uint8Array, digest: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [document] = yield* sql<{ id: number }>`
          INSERT INTO document (key, path) VALUES (${key}, ${relative}) RETURNING id`
        const hash = createHash("sha256")
        const chunker = RepoSearchChunk.make()
        const insert = (chunk: RepoSearchChunk.Chunk) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ id: number }>`
              INSERT INTO chunk (document_id, start_byte, end_byte, start_line, end_line, input)
              VALUES (${document!.id}, ${chunk.start}, ${chunk.end}, ${chunk.startLine}, ${chunk.endLine},
                ${sha256(chunk.bytes)})
              RETURNING id`
            yield* sql`INSERT INTO chunk_fts (rowid, path, body) VALUES (${row!.id}, ${relative}, ${decoder.decode(chunk.bytes)})`
          })
        yield* Stream.runForEach(source.read(relative), (piece) => {
          hash.update(piece)
          return Effect.forEach(chunker.push(piece), insert, { discard: true })
        })
        yield* Effect.forEach(chunker.end(), insert, { discard: true })
        if (hash.digest("hex") !== digest)
          return yield* new RepoSearchSource.ReadError({ path: relative, message: "file changed while indexing" })
        return document!.id
      }),
    )

  const reconcile: Interface["reconcile"] = (source) =>
    mapping.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const [root] = yield* sql<{ id: number; generation: number }>`
          INSERT INTO root (environment, path, generation, used_at) VALUES (${source.environment}, ${source.root}, 1, ${now})
          ON CONFLICT (environment, path) DO UPDATE SET generation = generation + 1, used_at = excluded.used_at
          RETURNING id, generation`
        const rootID = root!.id
        const generation = root!.generation
        const counts = { unchanged: 0, hashed: 0, chunked: 0, reused: 0, removed: 0, skipped: 0, unreadable: 0 }
        const touch = (relative: string) =>
          sql`UPDATE file SET seen = ${generation} WHERE root_id = ${rootID} AND path = ${relative}`

        const visit = (entry: RepoSearchSource.Entry) =>
          Effect.gen(function* () {
            if (!RepoSearchSource.eligiblePath(entry.path)) {
              counts.skipped++
              return
            }
            const [existing] = yield* sql<{ size: number; mtime: number }>`
              SELECT size, mtime FROM file WHERE root_id = ${rootID} AND path = ${entry.path}`
            if (existing && existing.size === entry.size && existing.mtime === entry.mtime) {
              counts.unchanged++
              return yield* touch(entry.path)
            }
            // An unreadable file keeps its previous mapping; it is not evidence of deletion.
            const preserve = Effect.gen(function* () {
              counts.unreadable++
              if (existing) yield* touch(entry.path)
            })
            counts.hashed++
            const inspected = yield* inspect(source, entry.path).pipe(Effect.result)
            if (inspected._tag === "Failure") return yield* preserve
            if (!inspected.success.textual) {
              counts.skipped++
              return
            }
            const key = sha256(`${RepoSearchChunk.VERSION}\0${entry.path}\0${inspected.success.digest}`)
            const [document] = yield* sql<{ id: number }>`SELECT id FROM document WHERE key = ${key}`
            if (document) counts.reused++
            const documentID =
              document?.id ??
              (yield* ingest(source, entry.path, key, inspected.success.digest).pipe(
                Effect.tap(() => Effect.sync(() => counts.chunked++)),
                Effect.catchTag("RepoSearchSource.ReadError", () => Effect.succeed(undefined)),
              ))
            if (documentID === undefined) return yield* preserve
            yield* sql`
              INSERT INTO file (root_id, path, document_id, size, mtime, seen)
              VALUES (${rootID}, ${entry.path}, ${documentID}, ${entry.size}, ${entry.mtime}, ${generation})
              ON CONFLICT (root_id, path) DO UPDATE SET
                document_id = excluded.document_id, size = excluded.size, mtime = excluded.mtime, seen = excluded.seen`
          })

        const partial = yield* Stream.runForEach(source.inventory, visit).pipe(
          Effect.as(undefined),
          Effect.catchTag("RepoSearchSource.ScanError", (error) => Effect.succeed(error.message)),
        )
        if (partial !== undefined)
          yield* sql`UPDATE root SET scan = 'partial', scan_error = ${partial}, unreadable = ${counts.unreadable},
            scanned_at = ${now} WHERE id = ${rootID}`
        if (partial === undefined)
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`DELETE FROM file WHERE root_id = ${rootID} AND seen < ${generation}`
              counts.removed = yield* changes
              yield* sql`UPDATE root SET scan = 'complete', scan_error = NULL, unreadable = ${counts.unreadable},
                scanned_at = ${now} WHERE id = ${rootID}`
            }),
          )
        return { ...counts, status: yield* status({ environment: source.environment, path: source.root }) }
      }),
    )

  const changes = sql<{ count: number }>`SELECT changes() AS count`.pipe(Effect.map((rows) => rows[0]?.count ?? 0))

  const embed: Interface["embed"] = (input) =>
    draining.withPermit(
      Effect.gen(function* () {
        const root = yield* findRoot(input.root)
        const finish = (batches: number, inputs: number, paused?: string) =>
          statusOf(root, input.embedder).pipe(
            Effect.map((status): EmbedResult => ({ status, batches, inputs, ...(paused ? { paused } : {}) })),
          )
        if (!root) return yield* finish(0, 0)
        yield* sql`INSERT OR IGNORE INTO space (key, dimensions) VALUES (${input.embedder.space}, ${input.embedder.dimensions})`
        const spaceID = (yield* findSpace(input.embedder))!
        const limit = input.batches ?? Number.POSITIVE_INFINITY
        let cursor = 0
        let batches = 0
        let inputs = 0
        while (batches < limit) {
          const paused = input.pause ? yield* input.pause : undefined
          if (paused !== undefined) return yield* finish(batches, inputs, paused)
          const rows = yield* sql<{ id: number; input: Uint8Array; bytes: number }>`
            SELECT c.id, c.input, c.end_byte - c.start_byte AS bytes FROM chunk c
            WHERE c.id > ${cursor}
              AND EXISTS (SELECT 1 FROM file f WHERE f.document_id = c.document_id AND f.root_id = ${root.id})
              AND NOT EXISTS (SELECT 1 FROM vector v WHERE v.space_id = ${spaceID} AND v.input = c.input)
              AND NOT EXISTS (SELECT 1 FROM vector_failure x WHERE x.space_id = ${spaceID} AND x.input = c.input)
            ORDER BY c.id LIMIT ${PAGE}`
          if (rows.length === 0) break
          const batch = new Map<string, { readonly id: number; readonly input: Uint8Array }>()
          let bytes = 0
          for (const row of rows) {
            const key = Buffer.from(row.input).toString("hex")
            if (!batch.has(key)) {
              if (batch.size >= BATCH_INPUTS || bytes + row.bytes > BATCH_BYTES) break
              batch.set(key, row)
              bytes += row.bytes
            }
            cursor = row.id
          }
          const selected = [...batch.values()]
          const texts = yield* Effect.forEach(selected, (row) =>
            sql<{ body: string }>`SELECT body FROM chunk_fts WHERE rowid = ${row.id}`.pipe(
              Effect.map((found) => found[0]?.body ?? ""),
            ),
          )
          const result = yield* input.embedder.embed(texts, "document").pipe(Effect.result)
          if (result._tag === "Failure") return yield* finish(batches, inputs, result.failure.message)
          const invalid = invalidVectors(result.success, texts.length, input.embedder.dimensions)
          yield* sql.withTransaction(
            Effect.forEach(
              selected,
              (row, index) =>
                invalid
                  ? sql`INSERT OR IGNORE INTO vector_failure (space_id, input, message) VALUES (${spaceID}, ${row.input}, ${invalid})`
                  : // A file removed while this batch ran is no longer referenced; its vector is not stored.
                    sql`INSERT OR IGNORE INTO vector (space_id, input, value)
                      SELECT ${spaceID}, ${row.input}, ${encodeVector(result.success[index]!)}
                      WHERE EXISTS (
                        SELECT 1 FROM chunk c JOIN file f ON f.document_id = c.document_id WHERE c.input = ${row.input}
                      )`,
              { discard: true },
            ),
          )
          batches++
          inputs += selected.length
        }
        return yield* finish(batches, inputs)
      }),
    )

  const search: Interface["search"] = (input) =>
    Effect.gen(function* () {
      const root = yield* findRoot(input.root)
      const status = yield* statusOf(root, input.embedder)
      if (!root) return { hits: [], method: "lexical", reason: "root has not been indexed", status } as SearchResult
      yield* sql`UPDATE root SET used_at = ${yield* Clock.currentTimeMillis} WHERE id = ${root.id}`
      const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 50)

      const lexical = new Map<string, { readonly score: number; readonly chunk: number }>()
      const match = ftsQuery(input.query)
      const matched = match
        ? yield* sql<{ path: string; chunk: number; score: number }>`
            SELECT f.path AS path, c.id AS chunk, -bm25(chunk_fts) AS score
            FROM chunk_fts
            JOIN chunk c ON c.id = chunk_fts.rowid
            JOIN file f ON f.document_id = c.document_id AND f.root_id = ${root.id}
            WHERE chunk_fts MATCH ${match}
            ORDER BY bm25(chunk_fts) LIMIT ${LEXICAL_CHUNKS}`
        : []
      for (const row of matched) if (!lexical.has(row.path)) lexical.set(row.path, row)

      const query = yield* queryVector(input.embedder, input.query, status)
      const semantic = new Map<string, { readonly score: number; readonly chunk: number }>()
      if (query.vector) {
        const spaceID = (yield* findSpace(input.embedder!))!
        // Exact cosine over current chunks, a page at a time; only per-file maxima for candidates are retained.
        let cursor = 0
        for (;;) {
          const page = yield* sql<{ id: number; path: string; value: Uint8Array }>`
            SELECT c.id AS id, f.path AS path, v.value AS value FROM chunk c
            JOIN file f ON f.root_id = ${root.id} AND f.document_id = c.document_id
            JOIN vector v ON v.space_id = ${spaceID} AND v.input = c.input
            WHERE c.id > ${cursor} ORDER BY c.id LIMIT ${PAGE}`
          if (page.length === 0) break
          for (const row of page) {
            const score = RepoSearchRank.similarity(query.vector, new Float32Array(row.value.slice().buffer))
            const previous = semantic.get(row.path)
            if (!previous || score > previous.score) semantic.set(row.path, { score, chunk: row.id })
          }
          cursor = page.at(-1)!.id
          if (semantic.size > 2 * SEMANTIC_FILES) trim(semantic, lexical, page.at(-1)!.path)
        }
        trim(semantic, lexical, undefined)
      }

      const candidates = [...new Set([...lexical.keys(), ...semantic.keys()])]
      const range = (values: number[]) =>
        values.length === 0 ? { min: 0, max: 0 } : { min: Math.min(...values), max: Math.max(...values) }
      const ranges = {
        lexical: range(candidates.map((file) => lexical.get(file)?.score ?? 0)),
        semantic: range(candidates.flatMap((file) => semantic.get(file)?.score ?? [])),
      }
      const ranked = candidates
        .map((file) => {
          const lexicalScore = lexical.get(file)?.score ?? 0
          const semanticScore = semantic.get(file)?.score
          // A file without a vector contributes nothing on the semantic channel.
          const score = RepoSearchRank.blend(lexicalScore, semanticScore ?? ranges.semantic.min, ranges)
          return { file, score, lexicalScore, semanticScore }
        })
        .sort(
          (left, right) => right.score - left.score || (left.file < right.file ? -1 : left.file > right.file ? 1 : 0),
        )
        .slice(0, limit)

      const hits = yield* Effect.forEach(ranked, (entry) =>
        Effect.gen(function* () {
          const chunk = lexical.get(entry.file)?.chunk ?? semantic.get(entry.file)!.chunk
          const [row] = yield* sql<{ start_line: number; end_line: number; body: string }>`
            SELECT c.start_line, c.end_line, t.body FROM chunk c JOIN chunk_fts t ON t.rowid = c.id WHERE c.id = ${chunk}`
          return {
            path: entry.file,
            score: entry.score,
            lexical: entry.lexicalScore,
            ...(entry.semanticScore === undefined ? {} : { semantic: entry.semanticScore }),
            startLine: row?.start_line ?? 0,
            endLine: row?.end_line ?? 0,
            text: row?.body ?? "",
          } satisfies Hit
        }),
      )
      const pending = (status.embeddings?.pending ?? 0) + (status.embeddings?.failed ?? 0)
      return {
        hits,
        method: query.vector ? (pending > 0 ? "partial-hybrid" : "hybrid") : "lexical",
        ...(query.reason ? { reason: query.reason } : {}),
        status,
      } satisfies SearchResult
    })

  const queryVector = (embedder: Embedder | undefined, text: string, status: Status) =>
    Effect.gen(function* () {
      const skip = (reason: string) => ({ vector: undefined, reason })
      if (!embedder) return skip("no local embedding model was provided")
      if (!status.embeddings?.embedded) return skip("no document embeddings yet")
      const result = yield* embedder.embed([text], "query").pipe(Effect.result)
      if (result._tag === "Failure") return skip(`query embedding failed: ${result.failure.message}`)
      const invalid = invalidVectors(result.success, 1, embedder.dimensions)
      if (invalid) return skip(`query embedding rejected: ${invalid}`)
      return { vector: result.success[0], reason: undefined }
    })

  const prune: Interface["prune"] = (input) =>
    mapping.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const roots = yield* sql<{ id: number; environment: string; path: string; used_at: number }>`
          SELECT id, environment, path, used_at FROM root ORDER BY id`
        const removed = yield* Effect.filter(roots, (root) =>
          now - root.used_at >= RETENTION_MS
            ? Effect.succeed(true)
            : input
                .state({ environment: root.environment, path: root.path })
                .pipe(Effect.map((state) => state === "missing")),
        )
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* Effect.forEach(
              removed,
              (root) =>
                Effect.all([
                  sql`DELETE FROM file WHERE root_id = ${root.id}`,
                  sql`DELETE FROM root WHERE id = ${root.id}`,
                ]),
              { discard: true },
            )
            yield* sql`DELETE FROM chunk_fts WHERE rowid IN (
              SELECT c.id FROM chunk c WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.document_id = c.document_id))`
            yield* sql`DELETE FROM chunk WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.document_id = chunk.document_id)`
            const chunks = yield* changes
            yield* sql`DELETE FROM document WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.document_id = document.id)`
            const documents = yield* changes
            yield* sql`DELETE FROM vector WHERE NOT EXISTS (SELECT 1 FROM chunk c WHERE c.input = vector.input)`
            const vectors = yield* changes
            yield* sql`DELETE FROM vector_failure WHERE NOT EXISTS (SELECT 1 FROM chunk c WHERE c.input = vector_failure.input)`
            return {
              roots: removed.map((root) => ({ environment: root.environment, path: root.path })),
              documents,
              chunks,
              vectors,
            } satisfies PruneResult
          }),
        )
      }),
    )

  return { reconcile, embed, search, status, prune }
}

const sha256 = (value: Uint8Array | string) => new Uint8Array(createHash("sha256").update(value).digest())

const encodeVector = (vector: ReadonlyArray<number>) => new Uint8Array(Float32Array.from(vector).buffer)

/** The completion boundary: exact count, exact dimensions and finite values, or the reason they are not. */
const invalidVectors = (vectors: ReadonlyArray<ReadonlyArray<number>>, count: number, dimensions: number) => {
  if (vectors.length !== count) return `expected ${count} vectors, received ${vectors.length}`
  const wrong = vectors.find((vector) => vector.length !== dimensions)
  if (wrong) return `expected ${dimensions} dimensions, received ${wrong.length}`
  if (vectors.some((vector) => !vector.every(Number.isFinite))) return "vector has a non-finite value"
  return undefined
}

/** Every word of the query as a quoted FTS5 term, so user text is never parsed as FTS syntax. */
const ftsQuery = (query: string) => (query.match(/[\p{L}\p{N}]+/gu) ?? []).map((term) => `"${term}"`).join(" OR ")

/** Keep lexical candidates and the best semantic files; never drop the file whose chunks may still be arriving. */
const trim = (
  semantic: Map<string, { readonly score: number; readonly chunk: number }>,
  lexical: ReadonlyMap<string, unknown>,
  current: string | undefined,
) => {
  const ranked = [...semantic.entries()]
    .filter(([file]) => !lexical.has(file) && file !== current)
    .sort(([leftFile, left], [rightFile, right]) => right.score - left.score || (leftFile < rightFile ? -1 : 1))
  for (const [file] of ranked.slice(SEMANTIC_FILES)) semantic.delete(file)
}

// The index holds source text: owner-only database and sidecars, created before SQLite opens them.
async function restrictToOwner(filename: string) {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 })
  if (process.platform === "win32") return
  if (!existsSync(filename)) closeSync(openSync(filename, "a", 0o600))
  await fs.chmod(filename, 0o600)
  await Promise.all(
    [`${filename}-wal`, `${filename}-shm`].map((file) =>
      fs.chmod(file, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      }),
    ),
  )
}
