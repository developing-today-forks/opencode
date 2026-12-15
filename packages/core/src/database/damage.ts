export * as DatabaseDamage from "./damage.js"

import { resultCode } from "#sqlite"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause, Context, Effect, Semaphore } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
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

/**
 * The fail-stop statement guard for one open database. The first corruption or I/O error marks the database damaged:
 * from then on every statement and transaction — including fibers already queued behind an in-flight transaction —
 * is rejected before it reaches SQLite, SQLite itself is switched to query_only with auto-checkpoint disabled, and
 * `retainWal` keeps the connection's eventual close from checkpointing a possibly poisoned WAL into the main file
 * (see `retainWal` in the SQLite drivers).
 */
export function guard(filename: string, options: GuardOptions) {
  const state: { damaged?: DamagedError } = {}
  // Serialize top-level statements/transactions ahead of the client's own semaphore so fibers waiting on an active
  // transaction re-check `state.damaged` AFTER acquiring their turn instead of running into SQLite after damage.
  // Nested statements/savepoints inside an active transaction already hold `gate` via `client.transactionService`.
  const gate = Semaphore.makeUnsafe(1)

  const lockConnection = options.lockConnection
    ? Effect.all([
        options.client.unsafe("PRAGMA query_only = ON").withoutTransform.pipe(Effect.ignore),
        options.client.unsafe("PRAGMA wal_autocheckpoint = 0").withoutTransform.pipe(Effect.ignore),
      ]).pipe(Effect.asVoid)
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
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> => {
    const run = Effect.suspend(
      (): Effect.Effect<A, E | SqlError, R> =>
        state.damaged
          ? Effect.fail(
              new SqlError({
                reason: new UnknownError({
                  cause: state.damaged,
                  message: state.damaged.message,
                  operation: "execute",
                }),
              }),
            )
          : effect.pipe(Effect.tapError(observe)),
    )
    return Effect.withFiber((fiber) =>
      Context.getOption(fiber.context, options.client.transactionService)._tag === "Some" ? run : gate.withPermit(run),
    )
  }
}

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
