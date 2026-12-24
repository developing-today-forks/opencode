export * as RepoSearchStore from "./store.js"

import { createHash } from "node:crypto"
import { closeSync, lstatSync, openSync, readdirSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { sqliteLayer } from "#sqlite"
import { ProtectedPaths } from "@opencode/util/protected-paths"
import { Array, Clock, Context, Effect, Layer, Schema, Semaphore, Stream } from "effect"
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
const PAGE = 256
/** SQLite `application_id` marking a file as this index ("OCRS"); no other file is ever written. */
export const APPLICATION_ID = 0x4f435253
/** SQLite `user_version` of this layout. Other versions fail to open rather than being migrated or cleared. */
export const SCHEMA_VERSION = 1
// Recorded when a reconcile starts, so an interrupted or killed scan never keeps an earlier "complete".
const IN_PROGRESS = "reconcile did not finish"

/**
 * Why an index file cannot be used: `foreign` is not this index, `obsolete` and `newer` are this index at
 * another layout version, and `unavailable` could not be opened or read as SQLite. The file is unchanged.
 */
export class OpenError extends Schema.TaggedError<OpenError>()("RepoSearchStore.OpenError", {
  reason: Schema.Literals(["foreign", "obsolete", "newer", "unavailable"]),
  message: Schema.String,
}) {}

/** Internal control flow: a paused read is neither an unreadable file nor a completed inventory. */
class ReconcilePaused extends Schema.TaggedError<ReconcilePaused>()("RepoSearchStore.ReconcilePaused", {
  message: Schema.String,
}) {}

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
  /** Why a pass stopped early; committed files remain and unseen mappings were not swept. */
  readonly paused?: string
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
  /** Marks a real search request before on-use pruning/reconciliation; background work must not call this. */
  readonly touch: (root: RootRef) => Effect.Effect<void, SqlError>
  /**
   * Name and stat every inventoried file; hash and chunk only files whose size, mtime or change token differ.
   * The scan is recorded as partial until a complete inventory sweeps unseen files.
   */
  readonly reconcile: (
    source: RepoSearchSource.Source,
    options?: { readonly pause?: Effect.Effect<string | undefined> },
  ) => Effect.Effect<ReconcileResult, SqlError>
  /** Embed missing current chunks in bounded batches, committing each batch. Never runs inside a transaction. */
  readonly embed: (input: {
    readonly root: RootRef
    readonly embedder: Embedder
    readonly batches?: number
    /** Checked before each batch; a reason stops the drain and leaves the work pending. */
    readonly pause?: Effect.Effect<string | undefined>
  }) => Effect.Effect<EmbedResult, SqlError>
  /**
   * Min/max-normalizes BM25 and per-file maximum cosine over every file in the root, then blends with
   * RepoSearchRank. Only search renews the root's retention. Searches run one at a time.
   */
  readonly search: (input: {
    readonly root: RootRef
    readonly query: string
    /** Finite, tool-validated result limit; clamped to 1..50 for internal callers. */
    readonly limit?: number
    readonly embedder?: Embedder
  }) => Effect.Effect<SearchResult, SqlError>
  readonly status: (root: RootRef, space?: Space) => Effect.Effect<Status, SqlError>
  /** Remove roots unused for RETENTION_MS or confirmed missing, then collect unreferenced rows. */
  readonly prune: (input: {
    readonly state: (root: RootRef) => Effect.Effect<RepoSearchSource.RootState>
  }) => Effect.Effect<PruneResult, SqlError>
}

/**
 * Opens a private index outside the session database; the connection closes with the scope. A new or empty
 * file becomes the index. An existing file is read-only checked first, and opened for writing only when it
 * carries this index's application id and schema version; anything else fails with OpenError, unchanged.
 * The caller owns single-writer coordination: the process-global service and its file lease share one store.
 */
export const open = Effect.fn("RepoSearchStore.open")(function* (filename: string) {
  const size = yield* Effect.tryPromise({
    try: () => createIfMissing(filename),
    catch: (cause) => unavailable(filename, cause),
  })
  if (size > 0) yield* Effect.scoped(Effect.flatMap(connect(filename, true), (sql) => requireOwned(sql, filename)))
  const sql = yield* connect(filename, false)
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        // Checked again under the write lock: another opener may have initialized the file meanwhile.
        const state = yield* requireOwned(sql, filename)
        if (state === "empty") {
          yield* Effect.forEach(SCHEMA, (statement) => sql.unsafe(statement), { discard: true })
          yield* sql.unsafe(`PRAGMA application_id = ${APPLICATION_ID}`)
          yield* sql.unsafe(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        }
      }),
    )
    .pipe(Effect.catchTag("SqlError", (error) => Effect.fail(unavailable(filename, error))))
  yield* sql`PRAGMA synchronous = NORMAL`.pipe(
    Effect.catchTag("SqlError", (error) => Effect.fail(unavailable(filename, error))),
  )
  // Connection-local scratch for one search at a time; the client has a single connection.
  yield* Effect.forEach(SCRATCH, (statement) => sql.unsafe(statement), { discard: true }).pipe(
    Effect.catchTag("SqlError", (error) => Effect.fail(unavailable(filename, error))),
  )
  yield* Effect.tryPromise({
    try: () => restrictToOwner(filename),
    catch: (cause) => unavailable(filename, cause),
  })
  return make(sql)
})

const connect = (filename: string, readonly: boolean) =>
  Layer.build(sqliteLayer({ filename, readonly })).pipe(
    Effect.map((context) => Context.get(context, SqlClient)),
    // The runtime adapter treats an unopenable file as a defect; here it is a labeled unavailable index.
    Effect.catchDefect((cause) => Effect.fail(unavailable(filename, cause))),
  )

const unavailable = (filename: string, cause: unknown) =>
  new OpenError({ reason: "unavailable", message: `cannot open repository index ${filename}: ${String(cause)}` })

/** `empty` for a file with no schema and no marker, `owned` for this index at this version; otherwise OpenError. */
const requireOwned = (sql: SqlClient, filename: string) =>
  Effect.gen(function* () {
    const [application] = yield* sql<{ application_id: number }>`PRAGMA application_id`
    const [version] = yield* sql<{ user_version: number }>`PRAGMA user_version`
    const [objects] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM sqlite_master`
    const id = application?.application_id ?? 0
    const layout = version?.user_version ?? 0
    if (id === 0 && layout === 0 && (objects?.n ?? 0) === 0) return "empty" as const
    if (id !== APPLICATION_ID)
      return yield* new OpenError({ reason: "foreign", message: `${filename} is not a repository index` })
    if (layout === SCHEMA_VERSION) return "owned" as const
    return yield* new OpenError({
      reason: layout > SCHEMA_VERSION ? "newer" : "obsolete",
      message: `${filename} has repository index layout ${layout}; this build supports ${SCHEMA_VERSION}`,
    })
  }).pipe(Effect.catchTag("SqlError", (error) => Effect.fail(unavailable(filename, error))))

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
    change TEXT NOT NULL,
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

const SCRATCH = [
  `CREATE TEMP TABLE IF NOT EXISTS search_score (
    path TEXT PRIMARY KEY,
    lexical REAL NOT NULL DEFAULT 0,
    lexical_chunk INTEGER,
    semantic REAL,
    semantic_chunk INTEGER
  ) WITHOUT ROWID`,
  `CREATE TEMP TABLE IF NOT EXISTS search_hit (path TEXT NOT NULL, chunk INTEGER NOT NULL, score REAL NOT NULL)`,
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
  const searching = Semaphore.makeUnsafe(1)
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

  const touchRoot: Interface["touch"] = (root) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap(
        (now) => sql`UPDATE root SET used_at = ${now} WHERE environment = ${root.environment} AND path = ${root.path}`,
      ),
      Effect.asVoid,
    )

  // Pass one: hash and check that every chunk is text, storing nothing.
  const inspect = (
    source: RepoSearchSource.Source,
    relative: string,
    checkpoint: Effect.Effect<void, ReconcilePaused>,
  ) =>
    Stream.runFold(
      source.read(relative).pipe(Stream.tap(() => checkpoint)),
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
  const ingest = (
    source: RepoSearchSource.Source,
    relative: string,
    key: Uint8Array,
    digest: string,
    checkpoint: Effect.Effect<void, ReconcilePaused>,
  ) =>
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
        yield* Stream.runForEach(source.read(relative).pipe(Stream.tap(() => checkpoint)), (piece) => {
          hash.update(piece)
          return Effect.forEach(chunker.push(piece), insert, { discard: true })
        })
        yield* Effect.forEach(chunker.end(), insert, { discard: true })
        if (hash.digest("hex") !== digest)
          return yield* new RepoSearchSource.ReadError({ path: relative, message: "file changed while indexing" })
        return document!.id
      }),
    )

  const reconcile: Interface["reconcile"] = (source, options = {}) =>
    mapping.withPermit(
      Effect.gen(function* () {
        const counts = { unchanged: 0, hashed: 0, chunked: 0, reused: 0, removed: 0, skipped: 0, unreadable: 0 }
        const before = options.pause ? yield* options.pause : undefined
        // A pre-work pause must not invalidate an existing complete root or even subscribe the inventory.
        if (before !== undefined)
          return {
            ...counts,
            paused: before,
            status: yield* status({ environment: source.environment, path: source.root }),
          }
        const checkpoint = options.pause
          ? Effect.flatMap(options.pause, (reason) =>
              reason === undefined ? Effect.void : Effect.fail(new ReconcilePaused({ message: reason })),
            )
          : Effect.void
        const now = yield* Clock.currentTimeMillis
        const [root] = yield* sql<{ id: number; generation: number }>`
          INSERT INTO root (environment, path, generation, scan, scan_error, used_at)
          VALUES (${source.environment}, ${source.root}, 1, 'partial', ${IN_PROGRESS}, ${now})
          ON CONFLICT (environment, path) DO UPDATE SET
            generation = generation + 1, scan = 'partial', scan_error = ${IN_PROGRESS}
          RETURNING id, generation`
        const rootID = root!.id
        const generation = root!.generation
        const touch = (relative: string) =>
          sql`UPDATE file SET seen = ${generation} WHERE root_id = ${rootID} AND path = ${relative}`

        const visit = (entry: RepoSearchSource.Entry) =>
          Effect.gen(function* () {
            yield* checkpoint
            if (
              !RepoSearchSource.eligiblePath(entry.path) ||
              RepoSearchSource.credentialPath(path.join(source.root, entry.path))
            ) {
              counts.skipped++
              return
            }
            const change = entry.change ?? ""
            const [existing] = yield* sql<{ size: number; mtime: number; change: string }>`
              SELECT size, mtime, change FROM file WHERE root_id = ${rootID} AND path = ${entry.path}`
            if (
              existing &&
              existing.size === entry.size &&
              existing.mtime === entry.mtime &&
              existing.change === change
            ) {
              counts.unchanged++
              return yield* touch(entry.path)
            }
            // An unreadable file keeps its previous mapping; it is not evidence of deletion.
            const preserve = Effect.gen(function* () {
              counts.unreadable++
              if (existing) yield* touch(entry.path)
            })
            counts.hashed++
            const inspected = yield* inspect(source, entry.path, checkpoint).pipe(
              Effect.catchTag("RepoSearchSource.ReadError", () => Effect.succeed(undefined)),
            )
            if (inspected === undefined) return yield* preserve
            if (!inspected.textual) {
              counts.skipped++
              return
            }
            const key = sha256(`${RepoSearchChunk.VERSION}\0${entry.path}\0${inspected.digest}`)
            const [document] = yield* sql<{ id: number }>`SELECT id FROM document WHERE key = ${key}`
            if (document) counts.reused++
            const documentID =
              document?.id ??
              (yield* ingest(source, entry.path, key, inspected.digest, checkpoint).pipe(
                Effect.tap(() => Effect.sync(() => counts.chunked++)),
                Effect.catchTag("RepoSearchSource.ReadError", () => Effect.succeed(undefined)),
              ))
            if (documentID === undefined) return yield* preserve
            yield* sql`
              INSERT INTO file (root_id, path, document_id, size, mtime, change, seen)
              VALUES (${rootID}, ${entry.path}, ${documentID}, ${entry.size}, ${entry.mtime}, ${change}, ${generation})
              ON CONFLICT (root_id, path) DO UPDATE SET
                document_id = excluded.document_id, size = excluded.size, mtime = excluded.mtime,
                change = excluded.change, seen = excluded.seen`
          })

        let paused: string | undefined
        const partial = yield* Stream.runForEach(source.inventory, visit).pipe(
          Effect.as(undefined),
          Effect.catchTag("RepoSearchSource.ScanError", (error) => Effect.succeed(error.message)),
          Effect.catchTag("RepoSearchStore.ReconcilePaused", (error) =>
            Effect.sync(() => {
              paused = error.message
              return `paused: ${error.message}`
            }),
          ),
        )
        if (paused !== undefined)
          // A partial pass cannot prove older unreadable files recovered; retain the known coverage lower bound.
          yield* sql`UPDATE root SET scan = 'partial', scan_error = ${partial}, unreadable = max(unreadable, ${counts.unreadable})
            WHERE id = ${rootID}`
        else if (partial !== undefined)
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
        return {
          ...counts,
          ...(paused !== undefined ? { paused } : {}),
          status: yield* status({ environment: source.environment, path: source.root }),
        }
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
          // Select pending chunks and read their exact FTS text atomically so concurrent prune cannot drop an
          // FTS row mid-batch and replace it with an empty string under a real chunk hash.
          const picked = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ id: number; input: Uint8Array; bytes: number }>`
                SELECT c.id, c.input, c.end_byte - c.start_byte AS bytes FROM chunk c
                WHERE c.id > ${cursor}
                  AND EXISTS (SELECT 1 FROM file f WHERE f.document_id = c.document_id AND f.root_id = ${root.id})
                  AND NOT EXISTS (SELECT 1 FROM vector v WHERE v.space_id = ${spaceID} AND v.input = c.input)
                  AND NOT EXISTS (SELECT 1 FROM vector_failure x WHERE x.space_id = ${spaceID} AND x.input = c.input)
                ORDER BY c.id LIMIT ${PAGE}`
              if (rows.length === 0) return undefined
              const batch = new Map<string, { readonly id: number; readonly input: Uint8Array }>()
              let bytes = 0
              let nextCursor = cursor
              for (const row of rows) {
                const key = Buffer.from(row.input).toString("hex")
                if (!batch.has(key)) {
                  if (batch.size >= BATCH_INPUTS || bytes + row.bytes > BATCH_BYTES) break
                  batch.set(key, row)
                  bytes += row.bytes
                }
                nextCursor = row.id
              }
              const items = yield* Effect.forEach([...batch.values()], (row) =>
                sql<{ body: string }>`SELECT body FROM chunk_fts WHERE rowid = ${row.id}`.pipe(
                  Effect.map((found) => (found[0] === undefined ? undefined : { ...row, body: found[0].body })),
                ),
              )
              return {
                cursor: nextCursor,
                selected: items.filter((item): item is NonNullable<typeof item> => item !== undefined),
              }
            }),
          )
          if (!picked) break
          if (picked.selected.length === 0) {
            cursor = picked.cursor
            continue
          }
          // Check admission only when pending work exists, immediately before inference and outside any lock.
          const paused = input.pause ? yield* input.pause : undefined
          if (paused !== undefined) return yield* finish(batches, inputs, paused)
          cursor = picked.cursor
          const selected = picked.selected
          const texts = selected.map((row) => row.body)
          const result = yield* input.embedder.embed(texts, "document").pipe(Effect.result)
          if (result._tag === "Failure") return yield* finish(batches, inputs, result.failure.message)
          // A count mismatch cannot be assigned safely to individual inputs. Leave them pending so a
          // healthy next call can resume, rather than permanently failing a whole batch.
          if (result.success.length !== texts.length)
            return yield* finish(batches, inputs, `expected ${texts.length} vectors, received ${result.success.length}`)
          yield* sql.withTransaction(
            Effect.forEach(
              selected,
              (row, index) => {
                const value = result.success[index]!
                const invalid = invalidVector(value, input.embedder.dimensions)
                return invalid
                  ? sql`INSERT OR IGNORE INTO vector_failure (space_id, input, message) VALUES (${spaceID}, ${row.input}, ${invalid})`
                  : // A file removed while this batch ran is no longer referenced; its vector is not stored.
                    sql`INSERT OR IGNORE INTO vector (space_id, input, value)
                      SELECT ${spaceID}, ${row.input}, ${encodeVector(value)}
                      WHERE EXISTS (
                        SELECT 1 FROM chunk c JOIN file f ON f.document_id = c.document_id WHERE c.input = ${row.input}
                      )`
              },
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
    searching.withPermit(
      Effect.gen(function* () {
        const initialRoot = yield* findRoot(input.root)
        const initialStatus = yield* statusOf(initialRoot, input.embedder)
        if (!initialRoot)
          return {
            hits: [],
            method: "lexical",
            reason: "root has not been indexed",
            status: initialStatus,
          } as SearchResult
        // Only search renews retention; reconcile alone must not keep an unused root alive.
        yield* sql`UPDATE root SET used_at = ${yield* Clock.currentTimeMillis} WHERE id = ${initialRoot.id}`
        const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 50)
        // Resolve the query vector before the SQL snapshot so native inference holds no database transaction.
        const query = yield* queryVector(input.embedder, input.query, initialStatus)

        // A reconciliation holds `mapping` across its whole inventory. A short SQL snapshot instead keeps scores
        // and snippets consistent while allowing a warming query to read already committed progress mid-scan.
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const root = yield* findRoot(input.root)
            const status = yield* statusOf(root, input.embedder)
            if (!root)
              return { hits: [], method: "lexical", reason: "root has not been indexed", status } as SearchResult
            const spaceID =
              query.vector && (status.embeddings?.embedded ?? 0) > 0 ? yield* findSpace(input.embedder!) : undefined
            const useSemantic = query.vector !== undefined && spaceID !== undefined

            // Scores for every file in the root live in connection-local scratch tables, not in JavaScript.
            // A file without a lexical match scores 0 on that channel; one without a vector has no semantic score.
            const clearScratch = Effect.ignore(
              Effect.all([sql`DELETE FROM temp.search_score`, sql`DELETE FROM temp.search_hit`], { discard: true }),
            )
            const hits = yield* Effect.gen(function* () {
              yield* sql`DELETE FROM temp.search_score`
              yield* sql`DELETE FROM temp.search_hit`
              yield* sql`INSERT INTO temp.search_score (path) SELECT path FROM file WHERE root_id = ${root.id}`
              const match = ftsQuery(input.query)
              if (match) {
                yield* sql`
                  INSERT INTO temp.search_hit (path, chunk, score)
                  SELECT f.path, c.id, -bm25(chunk_fts)
                  FROM chunk_fts
                  JOIN chunk c ON c.id = chunk_fts.rowid
                  JOIN file f ON f.document_id = c.document_id AND f.root_id = ${root.id}
                  WHERE chunk_fts MATCH ${match}`
                yield* fold("lexical")
              }

              if (useSemantic) {
                yield* sql`DELETE FROM temp.search_hit`
                // Exact cosine over current chunks a page at a time; each page keeps only its per-file maxima.
                let cursor = 0
                for (;;) {
                  const page = yield* sql<{ id: number; path: string; value: Uint8Array }>`
                    SELECT c.id AS id, f.path AS path, v.value AS value FROM chunk c
                    JOIN file f ON f.root_id = ${root.id} AND f.document_id = c.document_id
                    JOIN vector v ON v.space_id = ${spaceID} AND v.input = c.input
                    WHERE c.id > ${cursor} ORDER BY c.id LIMIT ${PAGE}`
                  if (page.length === 0) break
                  const best = new Map<string, { path: string; chunk: number; score: number }>()
                  for (const row of page) {
                    const score = RepoSearchRank.similarity(query.vector!, new Float32Array(row.value.slice().buffer))
                    const previous = best.get(row.path)
                    if (!previous || score > previous.score)
                      best.set(row.path, { path: row.path, chunk: row.id, score })
                  }
                  const maxima = [...best.values()]
                  if (Array.isArrayNonEmpty(maxima)) yield* sql`INSERT INTO temp.search_hit ${sql.insert(maxima)}`
                  cursor = page.at(-1)!.id
                }
                yield* fold("semantic")
              }

              const [bounds] = yield* sql<{
                lexical_min: number | null
                lexical_max: number | null
                semantic_min: number | null
                semantic_max: number | null
              }>`SELECT min(lexical) AS lexical_min, max(lexical) AS lexical_max,
                  min(semantic) AS semantic_min, max(semantic) AS semantic_max FROM temp.search_score`
              const ranges = {
                lexical: { min: bounds?.lexical_min ?? 0, max: bounds?.lexical_max ?? 0 },
                semantic: { min: bounds?.semantic_min ?? 0, max: bounds?.semantic_max ?? 0 },
              }
              // Blend page by page and keep only the best `limit` files.
              const top: { path: string; score: number; lexical: number; semantic: number | null; chunk: number }[] = []
              let after = ""
              for (;;) {
                const page = yield* sql<{
                  path: string
                  lexical: number
                  lexical_chunk: number | null
                  semantic: number | null
                  semantic_chunk: number | null
                }>`SELECT path, lexical, lexical_chunk, semantic, semantic_chunk FROM temp.search_score
                  WHERE path > ${after} AND (lexical_chunk IS NOT NULL OR semantic_chunk IS NOT NULL)
                  ORDER BY path LIMIT ${PAGE}`
                if (page.length === 0) break
                for (const row of page) {
                  // A file without a vector contributes nothing on the semantic channel.
                  const score = RepoSearchRank.blend(row.lexical, row.semantic ?? ranges.semantic.min, ranges)
                  const at = top.findIndex(
                    (entry) => score > entry.score || (score === entry.score && row.path < entry.path),
                  )
                  top.splice(at < 0 ? top.length : at, 0, {
                    path: row.path,
                    score,
                    lexical: row.lexical,
                    semantic: row.semantic,
                    chunk: pickChunk(row, ranges),
                  })
                  top.length = Math.min(top.length, limit)
                }
                after = page.at(-1)!.path
              }

              const resolved = yield* Effect.forEach(top, (entry) =>
                Effect.gen(function* () {
                  const [row] = yield* sql<{ start_line: number; end_line: number; body: string }>`
                    SELECT c.start_line, c.end_line, t.body FROM chunk c JOIN chunk_fts t ON t.rowid = c.id WHERE c.id = ${entry.chunk}`
                  if (!row) return undefined
                  return {
                    path: entry.path,
                    score: entry.score,
                    lexical: entry.lexical,
                    ...(entry.semantic === null ? {} : { semantic: entry.semantic }),
                    startLine: row.start_line,
                    endLine: row.end_line,
                    text: row.body,
                  } satisfies Hit
                }),
              )
              return resolved.filter((hit): hit is Hit => hit !== undefined)
            }).pipe(Effect.ensuring(clearScratch))

            const pending = (status.embeddings?.pending ?? 0) + (status.embeddings?.failed ?? 0)
            const reason = useSemantic ? undefined : (query.reason ?? "no document embeddings yet")
            return {
              hits,
              method: useSemantic ? (pending > 0 ? "partial-hybrid" : "hybrid") : "lexical",
              ...(reason ? { reason } : {}),
              status,
            } satisfies SearchResult
          }),
        )
      }),
    )

  // Each file's best chunk on one channel; SQLite takes the bare `chunk` from the row holding max(score).
  const fold = (channel: "lexical" | "semantic") =>
    channel === "lexical"
      ? sql`UPDATE temp.search_score SET lexical = best.score, lexical_chunk = best.chunk
          FROM (SELECT path, max(score) AS score, chunk FROM temp.search_hit GROUP BY path) AS best
          WHERE best.path = search_score.path`
      : sql`UPDATE temp.search_score SET semantic = best.score, semantic_chunk = best.chunk
          FROM (SELECT path, max(score) AS score, chunk FROM temp.search_hit GROUP BY path) AS best
          WHERE best.path = search_score.path`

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

  return { touch: touchRoot, reconcile, embed, search, status, prune }
}

const sha256 = (value: Uint8Array | string) => new Uint8Array(createHash("sha256").update(value).digest())

const encodeVector = (vector: ReadonlyArray<number>) => new Uint8Array(Float32Array.from(vector).buffer)

/** The completion boundary: exact count, exact dimensions and finite values, or the reason they are not. */
const invalidVectors = (vectors: ReadonlyArray<ReadonlyArray<number>>, count: number, dimensions: number) => {
  if (vectors.length !== count) return `expected ${count} vectors, received ${vectors.length}`
  return vectors.map((vector) => invalidVector(vector, dimensions)).find((invalid) => invalid !== undefined)
}

const invalidVector = (vector: ReadonlyArray<number>, dimensions: number) => {
  if (vector.length !== dimensions) return `expected ${dimensions} dimensions, received ${vector.length}`
  if (!vector.every((value) => Number.isFinite(Math.fround(value)))) return "vector has a non-finite float32 value"
  return undefined
}

/** Every word of the query as a quoted FTS5 term, so user text is never parsed as FTS syntax. */
const ftsQuery = (query: string) => (query.match(/[\p{L}\p{N}]+/gu) ?? []).map((term) => `"${term}"`).join(" OR ")

/** On a multi-chunk file, show the chunk from whichever channel contributed more to the 75/25 blended score. */
const pickChunk = (
  row: {
    readonly lexical: number
    readonly lexical_chunk: number | null
    readonly semantic: number | null
    readonly semantic_chunk: number | null
  },
  ranges: { readonly lexical: RepoSearchRank.Range; readonly semantic: RepoSearchRank.Range },
) => {
  if (row.lexical_chunk === null) return row.semantic_chunk!
  if (row.semantic_chunk === null || row.semantic === null) return row.lexical_chunk
  const lexical = (1 - RepoSearchRank.ARCTIC_WEIGHT) * RepoSearchRank.normalize(row.lexical, ranges.lexical)
  const semantic = RepoSearchRank.ARCTIC_WEIGHT * RepoSearchRank.normalize(row.semantic, ranges.semantic)
  return semantic > lexical ? row.semantic_chunk : row.lexical_chunk
}

// A missing index file is created exclusively owner-only before SQLite opens it,
// refusing creation if orphan DB group siblings (-wal/-shm/-journal/temp) already exist;
// an existing file is validated as non-symlink and singly-linked without touching it.
async function createIfMissing(filename: string) {
  const dir = path.dirname(filename)
  const base = path.basename(filename)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  let mainExists = true
  try {
    lstatSync(filename)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") mainExists = false
    else throw error
  }
  if (!mainExists) {
    for (const entry of readdirSync(dir)) {
      if (entry !== base && (entry.startsWith(`${base}-`) || entry.startsWith(`${base}.`))) {
        throw new Error(
          `Refusing to create fresh repository index ${filename}: found pre-existing orphan sibling ${path.join(dir, entry)}`,
        )
      }
    }
  }
  try {
    closeSync(openSync(filename, "wx", 0o600))
    return 0
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error
  }
  ProtectedPaths.assertNotAliased(filename, "repository search index")
  return (await fs.stat(filename)).size
}

// The index holds source text: owner-only database and sidecars, once the file is known to be this index.
async function restrictToOwner(filename: string) {
  if (process.platform === "win32") return
  await fs.chmod(filename, 0o600)
  await Promise.all(
    [`${filename}-wal`, `${filename}-shm`].map((file) =>
      fs.chmod(file, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      }),
    ),
  )
}
