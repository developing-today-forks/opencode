export * as DatabaseDamage from "./damage.js"

import { resultCode } from "#sqlite"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause, Effect } from "effect"
import { isSqlError, SqlError, UnknownError } from "effect/sql/SqlError"

// SQLite primary result codes after which the file can no longer be trusted: SQLITE_IOERR, SQLITE_CORRUPT and
// SQLITE_NOTADB. BUSY, FULL or READONLY leave the file intact and stay ordinary, per-request storage failures.
const fatal = new Set([10, 11, 26])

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

/**
 * The fail-stop statement guard for one open database. The first corruption or I/O error marks the database damaged:
 * from then on every statement and transaction is rejected before it reaches SQLite, so the server cannot keep
 * accepting work it silently fails to persist, and `retainWal` keeps the connection's eventual close from checkpointing
 * a possibly poisoned WAL into the main file (see `retainWal` in the SQLite drivers).
 */
export function guard(filename: string, retainWal?: (filename: string) => void) {
  const state: { damaged?: DamagedError } = {}

  const observe = (error: unknown) =>
    Effect.suspend(() => {
      if (state.damaged || !isSqlError(error)) return Effect.void
      const code = resultCode(error.reason.cause)
      if (code === undefined || !fatal.has(code & 0xff)) return Effect.void
      state.damaged = new DamagedError(filename, code)
      const retainFailure = retainWal ? retain(retainWal, filename) : "not supported for this database"
      return Effect.logError("DATABASE DAMAGED: refusing all further database work until restart", {
        filename,
        code,
        walRetained: retainFailure === undefined,
        ...(retainFailure ? { retainFailure } : {}),
        error,
      })
    })

  // Rejects `effect` once the database is damaged, and marks it damaged when `effect` fails with a fatal error.
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
    Effect.suspend(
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
