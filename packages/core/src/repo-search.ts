export * as RepoSearch from "./repo-search.js"

import fs from "node:fs/promises"
import path from "node:path"
import { Clock, Context, Deferred, Duration, Effect, Layer, Option, Queue, RcMap, Schema, Scope, Stream } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Bus } from "./bus.js"
import { Watcher } from "./filesystem/watcher.js"
import { RepoSearchEmbedding } from "./repo-search-embedding.js"
import { RepoSearchIndex } from "./repo-search-index.js"
import { RepoSearchMemory } from "./repo-search-memory.js"
import { RepoSearchSource } from "./repo-search/source.js"
import { RepoSearchStore } from "./repo-search/store.js"
import { RipgrepBinary } from "./ripgrep/binary.js"
import { SessionEvent } from "./session/event.js"
import { SessionExecution } from "./session/execution.js"

export const MAX_LIMIT = 50
export const DEFAULT_LIMIT = 10
/** A search waits this long for its reconciliation, then answers from what is indexed so far, as warming. */
export const RECONCILE_WAIT = "5 seconds"
/** A pure name and stat pass slower than this marks a root as large. */
export const SLOW_SCAN_MS = 150
/** How long a large root's complete scan may answer later searches, unless a watch event invalidated it. */
export const SCAN_REUSE_MS = 30_000
/** The most recent requesting Sessions a root remembers; any of them being active lets background work run. */
const MAX_REQUESTERS = 32
const ENVIRONMENT = "local"
// Internal pause reason: the drain stops so the worker reconciles before embedding further.
const RECONCILE_REQUESTED = "reconcile requested"
export const IDLE = "no requesting session is active"

export class SearchError extends Schema.TaggedError<SearchError>()("RepoSearch.SearchError", {
  reason: Schema.Literals(["disabled", "rejected", "busy", "unavailable", "index"]),
  message: Schema.String,
}) {}

export interface Coverage {
  /**
   * `current`: a complete scan under a live watch. `warming`: the scan or reconciliation is still running.
   * `partial`: the last scan could not traverse or read everything. `stale`: freshness is unknown (a change during
   * a reused query, no live watch or the last reconciliation failed).
   */
  readonly state: "current" | "warming" | "partial" | "stale"
  readonly watch: "watching" | "unavailable" | "lost"
  readonly status: RepoSearchStore.Status
  /** Why the last reconciliation failed, when results may not reflect current files. */
  readonly reconcileError?: string
  /** Why background embedding is not running, when it stopped with work left. */
  readonly paused?: string
  /** Set when a large root's recent complete scan answered without another pass: how old that scan is. */
  readonly reused?: { readonly ageMs: number }
}

export interface Result {
  /** The canonical directory searched; hit paths are relative to it. */
  readonly root: string
  readonly hits: ReadonlyArray<RepoSearchStore.Hit>
  readonly method: RepoSearchStore.SearchResult["method"]
  readonly reason?: string
  readonly coverage: Coverage
}

export interface SearchInput {
  /** Absolute local directory to search as an index root. */
  readonly root: string
  readonly query: string
  readonly limit: number
  readonly sessionID: string
}

/** Roots a caller activated. Closing the claim's scope releases their watches and background work. */
export interface Claim {
  readonly search: (input: SearchInput) => Effect.Effect<Result, SearchError>
}

export interface Interface {
  readonly claim: Effect.Effect<Claim, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/RepoSearch") {}

/** What background work reacts to. Production reads Session execution, the Bus and host memory. */
export interface SignalsInterface {
  /** Sessions executing in this process now. */
  readonly active: Effect.Effect<ReadonlySet<string>>
  /** Sessions as they start executing, to resume work paused while they were idle. */
  readonly started: Stream.Stream<string>
  /** A reason to pause before an embedding batch, checked only on demand. */
  readonly memory: Effect.Effect<string | undefined>
}

export class Signals extends Context.Service<Signals, SignalsInterface>()("@opencode/RepoSearch/Signals") {}

export const signalsLayer = Layer.effect(
  Signals,
  Effect.gen(function* () {
    const execution = yield* SessionExecution.Service
    const bus = yield* Bus.Service
    const host = yield* Effect.context<AppProcess.Service | FSUtil.Service>()
    return Signals.of({
      active: execution.active,
      started: bus.subscribe(SessionEvent.Execution.Started).pipe(Stream.map((event) => event.data.sessionID)),
      memory: RepoSearchMemory.pause.pipe(Effect.provideContext(host)),
    })
  }),
)

// Annotated: `SessionExecution.node`'s inferred type reaches back here through the Instance graph's plugins.
export const signalsNode: LayerNode.Provider<Signals, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Signals,
  layer: signalsLayer,
  deps: [SessionExecution.node, Bus.node, AppProcess.node, FSUtil.node],
})

interface Paused {
  readonly kind: "idle" | "model" | "other"
  readonly message: string
}

interface Root {
  readonly ref: RepoSearchStore.RootRef
  readonly source: RepoSearchSource.Source
  readonly requesters: Set<string>
  readonly wake: Queue.Queue<void>
  watch: Coverage["watch"]
  /** Something may have changed since the last reconciliation started. */
  dirty: boolean
  /** Watch invalidations, including those a background reconciliation clears while a query is in flight. */
  invalidation: number
  /** Resolved when the reconciliation after the current one finishes; a search waiting on it forces that run. */
  next: Deferred.Deferred<void> | undefined
  /** Resolved when the running reconciliation finishes. */
  current: Deferred.Deferred<void> | undefined
  /** Foreground callers actually waiting for reconciliation, including idle SDK callers. */
  waiters: number
  reconcileError: string | undefined
  paused: Paused | undefined
  /** The last pure stat pass was slower than SLOW_SCAN_MS. */
  slow: boolean
  /** When the last complete reconciliation finished. */
  scannedAt: number | undefined
}

export interface Options {
  /** Opens a root's source. Tests wrap the real local source to hold or time its inventory. */
  readonly source?: (
    input: Parameters<typeof RepoSearchSource.local>[0],
  ) => Effect.Effect<RepoSearchSource.Source, RepoSearchSource.ScanError>
}

export const layerWith = (options: Options = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const openSource = options.source ?? RepoSearchSource.local
      const index = yield* RepoSearchIndex.Service
      const embedding = yield* RepoSearchEmbedding.Service
      const signals = yield* Signals
      const watcher = yield* Watcher.Service
      const binary = yield* RipgrepBinary.Service
      const spawner = yield* ChildProcessSpawner
      const global = yield* Global.Service
      const guard = yield* Effect.promise(() => rootGuard(global))
      const live = new Map<string, Root>()

      const withStore = <A>(use: (store: RepoSearchStore.Interface) => Effect.Effect<A, SqlError>) =>
        Effect.scoped(Effect.flatMap(index.store, use)).pipe(
          Effect.mapError((error) =>
            error._tag === "RepoSearchIndex.UnavailableError"
              ? new SearchError({ reason: error.reason === "busy" ? "busy" : "unavailable", message: error.message })
              : new SearchError({ reason: "index", message: `repository index error: ${error.message}` }),
          ),
        )

      const requested = (root: Root) =>
        Effect.map(signals.active, (active) => [...root.requesters].some((session) => active.has(session)))

      // Only `missing` deletes a root's mapping; this server answers for local roots only.
      const rootState = (ref: RepoSearchStore.RootRef) =>
        ref.environment === ENVIRONMENT ? RepoSearchSource.rootState(ref.path) : Effect.succeed("unknown" as const)

      const reconcile = (root: Root) =>
        Effect.gen(function* () {
          const done = root.next ?? Deferred.makeUnsafe<void>()
          root.current = done
          root.next = undefined
          root.dirty = false
          yield* withStore((store) =>
            Effect.gen(function* () {
              const started = yield* Clock.currentTimeMillis
              const result = yield* store.reconcile(root.source, {
                pause: Effect.suspend(() =>
                  root.waiters > 0
                    ? Effect.succeed(undefined)
                    : Effect.map(requested(root), (active) => (active ? undefined : IDLE)),
                ),
              })
              if (result.paused !== undefined) {
                // Mark dirty before resolving this pass: a new caller must wait for its own resumable pass.
                root.dirty = true
                root.scannedAt = undefined
                root.paused = { kind: result.paused === IDLE ? "idle" : "other", message: result.paused }
                return
              }
              const finished = yield* Clock.currentTimeMillis
              // Only a pass that hashed nothing measures the root's size; hashing changed files is not repeated.
              if (result.hashed === 0) root.slow = finished - started > SLOW_SCAN_MS
              root.scannedAt = result.status.scan === "complete" ? finished : undefined
              // Prune after reconciling, so replaced documents leave the shared lexical statistics before queries.
              yield* store.prune({ state: rootState })
              root.reconcileError = undefined
            }),
          ).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                root.dirty = true
                root.reconcileError = error.message
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                root.current = undefined
                Deferred.doneUnsafe(done, Effect.void)
              }),
            ),
          )
        })

      // One cycle per wakeup: reconcile while dirty, then embed while a requesting Session is active. It ends when
      // nothing is left or a pause applies; only a later search, change or Session start wakes it again.
      const cycle = (root: Root) =>
        Effect.gen(function* () {
          let refingerprinted = false
          for (;;) {
            if (root.dirty) {
              if (root.next === undefined && !(yield* requested(root)))
                return void (root.paused = { kind: "idle", message: IDLE })
              const reconciled = yield* Effect.result(reconcile(root))
              // Reconciliation failure is tracked on `root.reconcileError`, never mislabeled as an embedding pause.
              if (reconciled._tag === "Failure") return
              continue
            }
            if (!(yield* requested(root))) return void (root.paused = { kind: "idle", message: IDLE })
            // The model is resolved again for every batch, so a replaced snapshot never keeps a superseded space.
            const resolved = yield* embedding.resolve
            if ("unavailable" in resolved) return void (root.paused = { kind: "model", message: resolved.unavailable })
            const result = yield* withStore((store) =>
              store.embed({
                root: root.ref,
                embedder: resolved.embedder,
                batches: 1,
                pause: Effect.gen(function* () {
                  if (root.dirty) return RECONCILE_REQUESTED
                  if (!(yield* requested(root))) return IDLE
                  const reason = yield* signals.memory
                  // Admission passed and a batch is about to run: clear any stale pause reason immediately.
                  if (reason === undefined) root.paused = undefined
                  return reason
                }),
              }),
            )
            if (result.paused === RECONCILE_REQUESTED) continue
            // A snapshot replaced since it was resolved: fingerprint it again, once per cycle.
            if (result.paused?.startsWith(RepoSearchEmbedding.SNAPSHOT_CHANGED) && !refingerprinted) {
              refingerprinted = true
              continue
            }
            if (result.paused !== undefined)
              return void (root.paused = { kind: result.paused === IDLE ? "idle" : "other", message: result.paused })
            if (result.batches === 0) return void (root.paused = undefined)
          }
        }).pipe(
          Effect.catch((error) => Effect.sync(() => void (root.paused = { kind: "other", message: error.message }))),
          Effect.withSpan("RepoSearch.cycle"),
        )

      const wake = (root: Root) => void Queue.offerUnsafe(root.wake, undefined)

      /** Waits for the reconciliation a dirty root needs, or one already running; true when it outlasted the wait. */
      const settle = (root: Root, deadline: bigint) =>
        Effect.gen(function* () {
          const waiting = root.dirty ? (root.next ??= Deferred.makeUnsafe<void>()) : root.current
          if (!waiting) return false
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              root.waiters++
              wake(root)
            }),
            () =>
              Clock.monotonicTimeNanos.pipe(
                Effect.flatMap((now) =>
                  Deferred.await(waiting).pipe(
                    Effect.timeoutOption(Duration.nanos(deadline > now ? deadline - now : 0n)),
                  ),
                ),
                Effect.map(Option.isNone),
              ),
            () => Effect.sync(() => void root.waiters--),
          )
        })

      const roots = yield* RcMap.make({
        lookup: (key: string) =>
          Effect.gen(function* () {
            const directory = key.slice(ENVIRONMENT.length + 1)
            const rg = yield* binary.filepath.pipe(
              Effect.mapError(
                (error) =>
                  new SearchError({ reason: "unavailable", message: `ripgrep is unavailable: ${error.message}` }),
              ),
            )
            const source = yield* openSource({ root: directory, rg, spawner, environment: ENVIRONMENT }).pipe(
              Effect.mapError((error) => new SearchError({ reason: "rejected", message: error.message })),
            )
            const root: Root = {
              ref: { environment: source.environment, path: source.root },
              source,
              requesters: new Set(),
              wake: yield* Queue.sliding<void>(1),
              watch: "unavailable",
              dirty: true,
              invalidation: 0,
              next: undefined,
              current: undefined,
              waiters: 0,
              reconcileError: undefined,
              paused: undefined,
              slow: false,
              scannedAt: undefined,
            }
            // Watch before the first enumeration, so a change during it is not lost. Readiness also resolves when
            // the watch cannot start or ends, so activation never hangs on it.
            const ready = yield* Deferred.make<void>()
            yield* watcher
              .subscribe(
                { path: source.root, type: "directory", ignore: [".git", "node_modules"] },
                Effect.sync(() => {
                  root.watch = "watching"
                  Deferred.doneUnsafe(ready, Effect.void)
                }),
              )
              .pipe(
                Effect.flatMap((updates) =>
                  Stream.runForEach(updates, (update) =>
                    Effect.sync(() => {
                      if (!relevant(source.root, update.path)) return
                      // The store reconciles whole roots by stat and hashes only changed files, so a boolean is the
                      // bounded dirty set: any number of changes collapses into one reconciliation.
                      root.dirty = true
                      root.invalidation++
                      wake(root)
                    }),
                  ),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    root.watch = root.watch === "watching" ? "lost" : "unavailable"
                    root.dirty = true
                    root.invalidation++
                    Deferred.doneUnsafe(ready, Effect.void)
                  }),
                ),
                Effect.forkScoped,
              )
            yield* Deferred.await(ready)
            yield* Queue.take(root.wake).pipe(Effect.andThen(cycle(root)), Effect.forever, Effect.forkScoped)
            live.set(key, root)
            yield* Effect.addFinalizer(() => Effect.sync(() => live.delete(key)))
            return root
          }),
      })

      // A Session starting again resumes the roots it asked for; nothing polls while it is idle.
      yield* signals.started.pipe(
        Stream.runForEach((session) =>
          Effect.sync(() => {
            for (const root of live.values()) if (root.requesters.has(session)) wake(root)
          }),
        ),
        Effect.forkScoped,
      )

      const claim = Effect.gen(function* () {
        const scope = yield* Scope.Scope
        const held = new Map<string, Root>()
        let closed = false
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => (closed = true)),
        )

        const activate = (key: string) => {
          const existing = held.get(key)
          if (existing) return Effect.succeed(existing)
          return RcMap.get(roots, key).pipe(
            Scope.provide(scope),
            Effect.tap((root) => Effect.sync(() => held.set(key, root))),
          )
        }

        const search = Effect.fn("RepoSearch.search")(function* (input: SearchInput) {
          if (closed) return yield* new SearchError({ reason: "disabled", message: "repository search is disabled" })
          const directory = yield* canonicalRoot(input.root, guard)
          const root = yield* activate(`${ENVIRONMENT}\0${directory}`)
          root.requesters.delete(input.sessionID)
          root.requesters.add(input.sessionID)
          if (root.requesters.size > MAX_REQUESTERS) root.requesters.delete(root.requesters.values().next().value!)
          // Marks the search before any reconciliation prunes, so this root's retention is renewed first.
          yield* withStore((store) => store.touch(root.ref))
          // Every search reconciles names and stats (hashing only changed files), which also sees ignore-file and
          // other inputs no watch reports. A large root may answer from a complete scan under 30 seconds old instead,
          // unless a watch event invalidated it; the result says so.
          const now = yield* Clock.currentTimeMillis
          const age =
            !root.dirty &&
            root.current === undefined &&
            root.watch === "watching" &&
            root.slow &&
            root.scannedAt !== undefined
              ? now - root.scannedAt
              : undefined
          const reused = age !== undefined && age >= 0 && age <= SCAN_REUSE_MS ? age : undefined
          const invalidation = root.invalidation
          if (reused === undefined) root.dirty = true
          const query = withStore((store) =>
            Effect.gen(function* () {
              const resolved = yield* embedding.resolve
              const embedder = "embedder" in resolved ? resolved.embedder : undefined
              return {
                resolved,
                result: yield* store.search({ root: root.ref, query: input.query, limit: input.limit, embedder }),
              }
            }),
          )
          const reconciling = root.dirty || root.current !== undefined
          // Share a monotonic deadline across recovery; wall-clock corrections only affect reported scan age.
          const deadline = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(RECONCILE_WAIT)
          let warming = yield* settle(root, deadline)
          let answer = yield* query
          // A root pruned or deleted since its last scan has no rows: rebuild it rather than answer empty.
          const missing = answer.result.status.scan === "never" && !warming && root.reconcileError === undefined
          if (missing) {
            root.dirty = true
            warming = yield* settle(root, deadline)
            answer = yield* query
          }
          const resolved = answer.resolved
          const result = answer.result
          // A previously missing model just resolved; clear only that stale pause, keeping valid memory/batch pauses.
          if ("embedder" in resolved && root.paused?.kind === "model") root.paused = undefined
          // The worker embeds after the reconciliation this search requested; otherwise resume pending embedding now.
          if (!reconciling) wake(root)
          const invalidated = reused !== undefined && root.invalidation !== invalidation
          const state: Coverage["state"] = warming
            ? "warming"
            : root.reconcileError !== undefined || invalidated
              ? "stale"
              : result.status.scan === "never"
                ? "warming"
                : result.status.scan === "partial" || result.status.unreadable > 0
                  ? "partial"
                  : root.watch !== "watching"
                    ? "stale"
                    : "current"
          const reason = "unavailable" in resolved ? resolved.unavailable : result.reason
          return {
            root: root.ref.path,
            hits: result.hits,
            method: result.method,
            ...(reason ? { reason } : {}),
            coverage: {
              state,
              watch: root.watch,
              status: result.status,
              ...(root.reconcileError ? { reconcileError: root.reconcileError } : {}),
              ...(root.paused && root.paused.kind !== "idle" ? { paused: root.paused.message } : {}),
              ...(reused !== undefined && !warming && !missing && !invalidated ? { reused: { ageMs: reused } } : {}),
            },
          } satisfies Result
        })

        return { search } satisfies Claim
      })

      return Service.of({ claim })
    }),
  )

export const layer = layerWith()

export const configured = (options: Options = {}) =>
  makeGlobalNode({
    service: Service,
    layer: layerWith(options),
    deps: [
      RepoSearchIndex.node,
      RepoSearchEmbedding.node,
      signalsNode,
      Watcher.node,
      RipgrepBinary.node,
      CrossSpawnSpawner.node,
      Global.node,
    ],
  })

export const node = configured()

// Changes to ignored dependency or VCS internals cannot change the inventory; everything else may.
const relevant = (root: string, file: string) => {
  const relative = path.relative(root, file)
  if (relative === "") return true
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false
  // Node's backend can report only a directory name. Apply subtree exclusions, not final-filename rules.
  return RepoSearchSource.eligiblePath(`${relative.replaceAll(path.sep, "/")}/_`)
}

interface Guard {
  readonly home: string
  /** OpenCode's data, configuration, state, cache, log and temporary directories. */
  readonly runtime: ReadonlyArray<string>
  /** Checkouts inside the runtime directories that are legitimate source roots. */
  readonly allowed: ReadonlyArray<string>
}

async function rootGuard(global: Global.Interface): Promise<Guard> {
  const canonical = (directory: string) => fs.realpath(directory).catch(() => path.resolve(directory))
  const [home, ...runtime] = await Promise.all(
    [global.home, global.data, global.config, global.state, global.cache, global.log, global.tmp].map(canonical),
  )
  const allowed = await Promise.all([global.repos, path.join(global.data, "worktree")].map(canonical))
  return { home: home!, runtime, allowed }
}

const within = (parent: string, child: string) => child === parent || RepoSearchSource.contains(parent, child)

/**
 * Only a selected directory is indexed, never an implicit sweep: credential directories, the home directory or
 * anything above it and OpenCode's own runtime directories (sessions, tool output, credentials, logs, this
 * index) are refused, while Git checkouts OpenCode keeps under its repository and worktree directories stay
 * searchable.
 */
const canonicalRoot = (input: string, guard: Guard) =>
  Effect.gen(function* () {
    const rejected = (message: string) => new SearchError({ reason: "rejected", message })
    const directory = yield* Effect.tryPromise({
      try: async () => {
        const real = await fs.realpath(input)
        return (await fs.stat(real)).isDirectory() ? real : undefined
      },
      catch: () => rejected(`cannot resolve search directory ${input}`),
    })
    if (!directory) return yield* rejected(`search path is not a directory: ${input}`)
    if (RepoSearchSource.credentialPath(directory))
      return yield* rejected(`${directory} is or is inside a credential directory and is not searchable`)
    if (within(directory, guard.home))
      return yield* rejected(`${directory} contains the home directory; search a project directory instead`)
    if (guard.allowed.some((allowed) => RepoSearchSource.contains(allowed, directory))) return directory
    if (guard.runtime.some((runtime) => within(directory, runtime) || within(runtime, directory)))
      return yield* rejected(
        `${directory} holds OpenCode runtime data, configuration, state, logs or temporary files and is not searchable`,
      )
    return directory
  })
