import path from "path"
import os from "os"
import { randomUUID } from "crypto"
import { Context, Effect, Function, Layer, Option, Schedule, Schema } from "effect"
import type { FileSystem, Scope } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { FSUtil } from "./fs-util.js"
import { Global } from "./global.js"
import { makeGlobalNode } from "./effect/app-node.js"
import { Hash } from "./hash.js"
import { ProcessIdentity } from "./process-identity.js"

export namespace EffectFlock {
  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  export class LockTimeoutError extends Schema.TaggedError<LockTimeoutError>()("LockTimeoutError", {
    key: Schema.String,
  }) {}

  export class LockCompromisedError extends Schema.TaggedError<LockCompromisedError>()("LockCompromisedError", {
    detail: Schema.String,
  }) {}

  class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    override get message() {
      return this.detail
    }
  }

  /** Internal: signals "lock is held, retry later". Never leaks to callers. */
  class NotAcquired extends Schema.TaggedError<NotAcquired>()("NotAcquired", {}) {}

  export type LockError = LockTimeoutError | LockCompromisedError

  export interface Options {
    readonly staleMs?: number
    readonly timeoutMs?: number
    /**
     * Stale-takeover policy. `"heartbeat"` (default) breaks a lock whose heartbeat aged out.
     * `"process"` additionally requires same-host proof the holder is dead or replaced before
     * breaking a stale lock, so a suspended-but-live holder keeps exclusivity (#3235); other
     * callers keep heartbeat behavior unchanged.
     */
    readonly liveness?: "heartbeat" | "process"
  }

  // ---------------------------------------------------------------------------
  // Timing defaults
  // ---------------------------------------------------------------------------

  const DEFAULT_STALE_MS = 60_000
  const DEFAULT_TIMEOUT_MS = 5 * 60_000
  const BASE_DELAY_MS = 100
  const MAX_DELAY_MS = 2_000

  const retrySchedule = (timeoutMs: number) =>
    Schedule.min([
      Schedule.exponential(BASE_DELAY_MS, 1.7),
      Schedule.spaced(Math.min(MAX_DELAY_MS, Math.max(BASE_DELAY_MS, Math.floor(timeoutMs / 10)))),
    ]).pipe(
      Schedule.jittered,
      Schedule.while((meta) => meta.elapsed < timeoutMs),
    )

  // ---------------------------------------------------------------------------
  // Lock metadata schema
  // ---------------------------------------------------------------------------

  const LockMetaJson = Schema.fromJsonString(
    Schema.Struct({
      token: Schema.String,
      pid: Schema.Number,
      hostname: Schema.String,
      createdAt: Schema.String,
      // Holder process identity, recorded under the "process" liveness policy so a later
      // acquirer can tell a suspended holder from a dead/replaced one. Optional so locks
      // written by older versions still decode.
      identity: Schema.optional(
        Schema.Struct({
          bootId: Schema.optional(Schema.String),
          startTime: Schema.optional(Schema.String),
        }),
      ),
    }),
  )

  const decodeMeta = Schema.decodeUnknownSync(LockMetaJson)
  const encodeMeta = Schema.encodeSync(LockMetaJson)

  // ---------------------------------------------------------------------------
  // Service
  // ---------------------------------------------------------------------------

  export interface Interface {
    readonly acquire: (key: string, dir?: string, options?: Options) => Effect.Effect<void, LockError, Scope.Scope>
    readonly withLock: {
      (
        key: string,
        dir?: string,
        options?: Options,
      ): <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | LockError, R>
      <A, E, R>(
        body: Effect.Effect<A, E, R>,
        key: string,
        dir?: string,
        options?: Options,
      ): Effect.Effect<A, E | LockError, R>
    }
  }

  export class Service extends Context.Service<Service, Interface>()("EffectFlock") {}

  // ---------------------------------------------------------------------------
  // Layer
  // ---------------------------------------------------------------------------

  // Lock file mtimes come from the system clock, so staleness must be measured against it too. The monotonic
  // performance clock can lag it by hours (it stops while the machine sleeps), which made stale locks look fresh.
  function wall() {
    return Date.now()
  }

  const mtimeMs = (info: FileSystem.File.Info) => Option.getOrElse(info.mtime, () => new Date(0)).getTime()

  const isPathGone = (e: PlatformError) => e.reason._tag === "NotFound" || e.reason._tag === "Unknown"

  // Windows answers EPERM for a path whose deletion hasn't finished, where other systems say it exists or is gone.
  const isDeleting = (e: PlatformError) => process.platform === "win32" && FSUtil.isAccessDenied(e)

  const layer: Layer.Layer<Service, never, Global.Service | FSUtil.Service> = Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const fs = yield* FSUtil.Service
      const lockRoot = path.join(global.state, "locks")
      const hostname = os.hostname()
      const ensuredDirs = new Set<string>()

      // -- helpers (close over fs) --

      const safeStat = (file: string) =>
        fs.stat(file).pipe(
          Effect.catchIf(
            (e) => isPathGone(e) || isDeleting(e),
            () => Effect.void,
          ),
          Effect.orDie,
        )

      const forceRemove = (target: string) => fs.remove(target, { recursive: true }).pipe(Effect.ignore)

      /** Atomic mkdir — returns true if created, false if already exists, dies on other errors. */
      const atomicMkdir = (dir: string) =>
        fs.makeDirectory(dir, { mode: 0o700 }).pipe(
          // Waits out the previous owner's deletion, up to 2.5 seconds. A lock root that can't be written also answers
          // EPERM on Windows, so this can't wait for as long as a held lock does.
          Effect.retry({ while: isDeleting, schedule: Schedule.exponential(10), times: 8 }),
          Effect.as(true),
          Effect.catchIf(
            (e) => e.reason._tag === "AlreadyExists",
            () => Effect.succeed(false),
          ),
          Effect.orDie,
        )

      /** Write with exclusive create — compromised error if file already exists. */
      const exclusiveWrite = (filePath: string, content: string, lockDir: string, detail: string) =>
        fs.writeFileString(filePath, content, { flag: "wx" }).pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              yield* forceRemove(lockDir)
              return yield* new LockCompromisedError({ detail })
            }),
          ),
        )

      const cleanStaleBreaker = Effect.fnUntraced(function* (breakerPath: string, staleMs: number) {
        const bs = yield* safeStat(breakerPath)
        if (bs && wall() - mtimeMs(bs) > staleMs) yield* forceRemove(breakerPath)
        return false
      })

      const ensureDir = Effect.fnUntraced(function* (dir: string) {
        if (ensuredDirs.has(dir)) return
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie)
        ensuredDirs.add(dir)
      })

      const isStale = Effect.fnUntraced(function* (
        lockDir: string,
        heartbeatPath: string,
        metaPath: string,
        staleMs: number,
      ) {
        const now = wall()

        const hb = yield* safeStat(heartbeatPath)
        if (hb) return now - mtimeMs(hb) > staleMs

        const meta = yield* safeStat(metaPath)
        if (meta) return now - mtimeMs(meta) > staleMs

        const dir = yield* safeStat(lockDir)
        if (!dir) return false

        return now - mtimeMs(dir) > staleMs
      })

      /**
       * Whether a stale lock may be broken. Heartbeat policy: staleness alone decides.
       * Process policy: staleness plus same-host proof of a dead/replaced holder; a live
       * holder with matching identity (e.g. suspended past the stale window), a cross-host
       * holder, or unreadable identity all fail closed. A missing/unreadable meta file means
       * the holder crashed before recording identity — it never returned from acquire, so its
       * exclusive heartbeat/meta writes will collide with the new owner's and it cannot have
       * done protected work yet; breaking is deliberate there.
       */
      const canBreak = Effect.fnUntraced(function* (
        lockDir: string,
        heartbeatPath: string,
        metaPath: string,
        staleMs: number,
        liveness: Options["liveness"],
      ) {
        if (!(yield* isStale(lockDir, heartbeatPath, metaPath, staleMs))) return false
        if (liveness !== "process") return true
        const raw = yield* fs.readFileString(metaPath).pipe(Effect.catch(() => Effect.void))
        if (raw === undefined) return true
        const meta = yield* Effect.sync(() => {
          try {
            return decodeMeta(raw)
          } catch {
            return undefined
          }
        })
        if (!meta) return true
        if (meta.hostname !== hostname) return false
        const inspected = yield* Effect.promise(() => ProcessIdentity.read(meta.pid))
        if (ProcessIdentity.differs(meta.identity, inspected)) return true
        const dead = yield* Effect.sync(() => {
          try {
            process.kill(meta.pid, 0)
            return false
          } catch (error) {
            return error instanceof Error && "code" in error && error.code === "ESRCH"
          }
        })
        if (dead) return true
        // Live pid: only a complete recorded identity matching the live process proves this
        // is the holder (fail closed); anything else is also fail-closed, since PID reuse
        // without a recorded identity cannot be distinguished from the suspended holder.
        return false
      })

      // -- single lock attempt --

      type Handle = { token: string; metaPath: string; heartbeatPath: string; lockDir: string }

      const tryAcquireLockDir = (
        lockDir: string,
        key: string,
        staleMs: number,
        liveness: Options["liveness"],
        identity: ProcessIdentity.Snapshot | undefined,
      ) =>
        Effect.gen(function* () {
          const token = randomUUID()
          const metaPath = path.join(lockDir, "meta.json")
          const heartbeatPath = path.join(lockDir, "heartbeat")

          // Atomic mkdir — the POSIX lock primitive
          const created = yield* atomicMkdir(lockDir)

          if (!created) {
            if (!(yield* canBreak(lockDir, heartbeatPath, metaPath, staleMs, liveness))) return yield* new NotAcquired()

            // Stale — race for breaker ownership
            const breakerPath = lockDir + ".breaker"

            const claimed = yield* fs.makeDirectory(breakerPath, { mode: 0o700 }).pipe(
              Effect.as(true),
              Effect.catchIf(
                (e) => e.reason._tag === "AlreadyExists",
                () => cleanStaleBreaker(breakerPath, staleMs),
              ),
              Effect.catchIf(
                (e) => isPathGone(e) || isDeleting(e),
                () => Effect.succeed(false),
              ),
              Effect.orDie,
            )

            if (!claimed) return yield* new NotAcquired()

            // We own the breaker — double-check staleness, nuke, recreate
            const recreated = yield* Effect.gen(function* () {
              if (!(yield* canBreak(lockDir, heartbeatPath, metaPath, staleMs, liveness))) return false
              yield* forceRemove(lockDir)
              return yield* atomicMkdir(lockDir)
            }).pipe(Effect.ensuring(forceRemove(breakerPath)))

            if (!recreated) return yield* new NotAcquired()
          }

          // We own the lock dir — write heartbeat + meta with exclusive create
          yield* exclusiveWrite(heartbeatPath, "", lockDir, "heartbeat already existed")

          const metaJson = encodeMeta({
            token,
            pid: process.pid,
            hostname,
            createdAt: new Date().toISOString(),
            ...(identity ? { identity } : {}),
          })
          yield* exclusiveWrite(metaPath, metaJson, lockDir, "meta.json already existed")

          return { token, metaPath, heartbeatPath, lockDir } satisfies Handle
        }).pipe(
          Effect.withSpan("EffectFlock.tryAcquire", {
            attributes: { key },
          }),
        )

      // -- retry wrapper (preserves Handle type) --

      const acquireHandle = (
        lockfile: string,
        key: string,
        options: { staleMs: number; timeoutMs: number; liveness: Options["liveness"] },
        identity: ProcessIdentity.Snapshot | undefined,
      ): Effect.Effect<Handle, LockError> =>
        tryAcquireLockDir(lockfile, key, options.staleMs, options.liveness, identity).pipe(
          Effect.retry({
            while: (err) => err._tag === "NotAcquired",
            schedule: retrySchedule(options.timeoutMs),
          }),
          Effect.catchTag("NotAcquired", () => Effect.fail(new LockTimeoutError({ key }))),
          Effect.timeoutOrElse({
            duration: options.timeoutMs,
            orElse: () => Effect.fail(new LockTimeoutError({ key })),
          }),
        )

      // -- release --

      const release = (handle: Handle) =>
        Effect.gen(function* () {
          const raw = yield* fs.readFileString(handle.metaPath).pipe(
            Effect.catch((err) => {
              if (isPathGone(err)) return Effect.die(new ReleaseError({ detail: "metadata missing" }))
              return Effect.die(err)
            }),
          )

          const parsed = yield* Effect.try({
            try: () => decodeMeta(raw),
            catch: (cause) => new ReleaseError({ detail: "metadata invalid", cause }),
          }).pipe(Effect.orDie)

          if (parsed.token !== handle.token) return yield* Effect.die(new ReleaseError({ detail: "token mismatch" }))

          yield* forceRemove(handle.lockDir)
        })

      // -- build service --

      const acquire = Effect.fn("EffectFlock.acquire")(function* (key: string, dir?: string, options: Options = {}) {
        const lockDir = dir ?? lockRoot
        const staleMs = options.staleMs ?? DEFAULT_STALE_MS
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
        yield* ensureDir(lockDir)

        const lockfile = path.join(lockDir, Hash.fast(key) + ".lock")

        // Read our own identity before the acquisition deadline starts, so slow identity
        // discovery (Windows CIM) does not consume a short caller's whole budget (#3235).
        const identity =
          options.liveness === "process" ? yield* Effect.promise(() => ProcessIdentity.read(process.pid)) : undefined

        // acquireRelease: acquire is uninterruptible, release is guaranteed
        const handle = yield* Effect.acquireRelease(
          acquireHandle(lockfile, key, { staleMs, timeoutMs, liveness: options.liveness }, identity),
          (handle) => release(handle),
        )

        // Heartbeat fiber — scoped, so it's interrupted before release runs
        yield* Effect.suspend(() => {
          const now = new Date()
          return fs.utimes(handle.heartbeatPath, now, now)
        }).pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced(Math.max(100, Math.floor(staleMs / 3)))),
          Effect.forkScoped,
        )
      })

      const withLock: Interface["withLock"] = Function.dual(
        (args) => Effect.isEffect(args[0]),
        <A, E, R>(
          body: Effect.Effect<A, E, R>,
          key: string,
          dir?: string,
          options?: Options,
        ): Effect.Effect<A, E | LockError, R> =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* acquire(key, dir, options)
              return yield* body
            }),
          ),
      )

      return Service.of({ acquire, withLock })
    }),
  )

  export const node = makeGlobalNode({ service: Service, layer: layer, deps: [Global.node, FSUtil.node] })
}
