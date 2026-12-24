export * as DatabaseDamage from "./damage.js"

import { resultCode } from "#sqlite"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause, Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { isSqlError, SqlError, UnknownError } from "effect/sql/SqlError"

// SQLite primary result codes after which the file can no longer be trusted: SQLITE_IOERR (10), SQLITE_CORRUPT (11)
// and SQLITE_NOTADB (26). BUSY, FULL or READONLY leave the file intact and stay ordinary, per-request storage failures.
const fatalPrimary = new Set([10, 11, 26])

// SQLITE_CORRUPT_VTAB (11 | (1 << 8) = 267) is reported by virtual tables such as external-content FTS5 indexes when
// the index drifts out of sync with its content table, even while every database page is intact. Exclude it so a
// drifted search index falls back per-query instead of fail-stopping a healthy database.
const SQLITE_CORRUPT_VTAB = 267

export function isFatalResultCode(code: number): boolean {
  if (code === SQLITE_CORRUPT_VTAB) return false
  return fatalPrimary.has(code & 0xff)
}

/** Every statement after the first damage report fails with this cause instead of reaching SQLite. */
export class DamagedError extends Error {
  constructor(
    readonly filename: string,
    readonly code: number,
  ) {
    super(
      `Database ${filename} is damaged (SQLite result code ${code}); this server stopped using it and will not write ` +
        "or checkpoint it again. Stop every process using the file, keep the database and its -wal/-shm files " +
        "together, and restore or repair them before restarting.",
    )
  }
}

export interface GuardOptions {
  readonly client: SqlClient
  readonly retainWal?: (filename: string) => void
  readonly lockConnection?: boolean
}

type MutableConnection = { -readonly [K in keyof Connection]: Connection[K] }

const isRollback = (query: string) => /^\s*ROLLBACK\b/i.test(query)

const damagedError = (damaged: DamagedError) =>
  Effect.fail(
    new SqlError({
      reason: new UnknownError({
        cause: damaged,
        message: damaged.message,
        operation: "execute",
      }),
    }),
  )

/**
 * Build the fail-stop statement guard for one open database and attach an after-acquire check onto the client's
 * underlying Connection. The first corruption or I/O error marks the database damaged: from then on every statement
 * and transaction — including fibers already queued on the client's semaphore behind an in-flight transaction —
 * fails with `DamagedError` before reaching SQLite (while ROLLBACK cleanup still completes), SQLite itself is
 * switched to `query_only` with `wal_autocheckpoint = 0`, and `retainWal` prevents a close-time WAL checkpoint.
 */
export const guard = Effect.fnUntraced(function* (filename: string, options: GuardOptions) {
  const state: { damaged?: DamagedError } = {}
  let rawExecute: Connection["execute"] | undefined

  yield* Effect.scoped(
    Effect.flatMap(options.client.reserve, (conn) =>
      Effect.sync(() => {
        if (!Object.isExtensible(conn)) return
        const target = conn as MutableConnection
        const origExecute = target.execute.bind(conn)
        const origExecuteRaw = target.executeRaw.bind(conn)
        const origExecuteValues = target.executeValues.bind(conn)
        const origExecuteValuesUnprepared = target.executeValuesUnprepared.bind(conn)
        const origExecuteUnprepared = target.executeUnprepared.bind(conn)
        // Call origExecute (not origExecuteUnprepared, which delegates to this.execute in bun/node SqliteClient)
        // so lockConnection pragmas bypass the damaged guard after state.damaged is set.
        rawExecute = origExecute

        // Checked synchronously after the client's semaphore is acquired, adding zero Effect ops on healthy calls.
        target.execute = (query, params, transformRows) =>
          state.damaged && !isRollback(query)
            ? damagedError(state.damaged)
            : origExecute(query, params, transformRows)
        target.executeRaw = (query, params) =>
          state.damaged && !isRollback(query) ? damagedError(state.damaged) : origExecuteRaw(query, params)
        target.executeValues = (query, params) =>
          state.damaged && !isRollback(query) ? damagedError(state.damaged) : origExecuteValues(query, params)
        target.executeValuesUnprepared = (query, params) =>
          state.damaged && !isRollback(query)
            ? damagedError(state.damaged)
            : origExecuteValuesUnprepared(query, params)
        target.executeUnprepared = (query, params, transformRows) =>
          state.damaged && !isRollback(query)
            ? damagedError(state.damaged)
            : origExecuteUnprepared(query, params, transformRows)
      }),
    ),
  ).pipe(Effect.ignore)

  const lockConnection = options.lockConnection
    ? Effect.suspend(() => {
        if (rawExecute) {
          return Effect.all([
            rawExecute("PRAGMA query_only = ON", [], undefined).pipe(Effect.ignore),
            rawExecute("PRAGMA wal_autocheckpoint = 0", [], undefined).pipe(Effect.ignore),
          ]).pipe(Effect.asVoid)
        }
        return Effect.void
      })
    : Effect.void

  const observe = (error: unknown) =>
    Effect.suspend(() => {
      if (state.damaged || !isSqlError(error)) return Effect.void
      const code = resultCode(error.reason.cause)
      if (code === undefined || !isFatalResultCode(code)) return Effect.void
      state.damaged = new DamagedError(filename, code)
      const retainFailure = options.retainWal
        ? retain(options.retainWal, filename)
        : "not supported for this database"
      return lockConnection.pipe(
        Effect.andThen(
          Effect.logError("DATABASE DAMAGED: refusing all further database work until restart", {
            filename,
            code,
            walRetained: retainFailure === undefined,
            ...(retainFailure ? { retainFailure } : {}),
            error,
          }),
        ),
      )
    })

  // Rejects `effect` once the database is damaged, and marks it damaged when `effect` fails with a fatal error.
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
    Effect.suspend(
      (): Effect.Effect<A, E | SqlError, R> =>
        state.damaged ? damagedError(state.damaged) : effect.pipe(Effect.tapError(observe)),
    )
})

/** True when a query or SQL failure was rejected by the fail-stop damage guard. */
export function isDamagedFailure(error: unknown): boolean {
  if (error instanceof DamagedError) return true
  if (isSqlError(error)) return error.reason.cause instanceof DamagedError
  if (error instanceof EffectDrizzleQueryError && Cause.isCause(error.cause)) {
    return error.cause.reasons.some((reason) => {
      if (Cause.isInterruptReason(reason)) return false
      return isDamagedFailure(Cause.isFailReason(reason) ? reason.error : reason.defect)
    })
  }
  return false
}

// Pinning the WAL is best effort: the damage is already recorded and every later statement is rejected either way.
function retain(retainWal: (filename: string) => void, filename: string) {
  try {
    retainWal(filename)
    return undefined
  } catch (error) {
    return String(error)
  }
}
