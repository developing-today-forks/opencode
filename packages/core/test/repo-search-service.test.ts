import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Embeddings } from "@opencode/core/embeddings"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { RepoSearch } from "@opencode/core/repo-search"
import { RepoSearchEmbedding } from "@opencode/core/repo-search-embedding"
import { RepoSearchIndex } from "@opencode/core/repo-search-index"
import { RepoSearchSource } from "@opencode/core/repo-search/source"
import { RepoSearchStore } from "@opencode/core/repo-search/store"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"
import { advance, drain } from "./lib/clock"
import { it } from "./lib/effect"

const describeLocal = Bun.which("rg") || existsSync(path.join(Global.Path.bin, "rg")) ? describe : describe.skip
const posixUser = process.platform !== "win32" && process.getuid?.() !== 0
// Directory-permission faults need POSIX modes and a non-root user; elsewhere the case is reported as skipped.
const itPosix = posixUser ? it.effect : it.effect.skip

const SESSION = "ses_repo_search_service"

// Literal fixture documents and their literal vectors; the store, not the fake, does all ranking.
const FILES = {
  "src/auth.ts":
    "export function verifyCredentials(user: string, password: string) {\n  return checkPasswordHash(user, password)\n}\n",
  "docs/billing.md": "# Invoices\n\nMonthly invoices are generated on the first day of each month.\n",
  "src/queue.ts": "export class JobQueue {\n  enqueue(job: Job) {\n    this.jobs.push(job)\n  }\n}\n",
}
const vectorFor = (text: string) => {
  if (text.includes("verifyCredentials")) return [1, 0, 0]
  if (text.includes("Invoices")) return [0, 1, 0]
  if (text.includes("JobQueue")) return [0, 0, 1]
  return [0.58, 0.58, 0.58]
}

interface FakeWatch {
  readonly path: string
  readonly updates: Queue.Queue<Watcher.Update, Cause.Done>
  readonly closed: Deferred.Deferred<void>
  /** Whether the index already held this root when its watch was established. */
  readonly indexedBefore: boolean
}

const fakes = (global: string, home?: string) =>
  Effect.gen(function* () {
    const embedCalls: Array<{
      readonly inputs: ReadonlyArray<string>
      readonly purpose: string
      readonly space: string
    }> = []
    const memoryCalls = yield* Queue.unbounded<void>()
    const activeCalls = yield* Queue.unbounded<void>()
    const watches = yield* Queue.unbounded<FakeWatch>()
    const started = yield* Queue.unbounded<string>()
    const state = {
      active: new Set<string>([SESSION]),
      memory: undefined as string | undefined,
      watch: "ready" as "ready" | "unavailable",
      space: "test-space/service-v1",
      unavailable: undefined as string | undefined,
      /** When set, document batches signal `entered` and wait on `gate` before returning vectors. */
      gate: undefined as
        | { readonly entered: Deferred.Deferred<void>; readonly gate: Deferred.Deferred<void> }
        | undefined,
      queryGate: undefined as
        | { readonly entered: Deferred.Deferred<void>; readonly gate: Deferred.Deferred<void> }
        | undefined,
    }
    const embedder = (space = state.space): RepoSearchStore.Embedder => ({
      space,
      dimensions: 3,
      embed: (inputs, purpose) =>
        Effect.gen(function* () {
          const gate = purpose === "document" ? state.gate : state.queryGate
          if (gate) {
            yield* Deferred.succeed(gate.entered, undefined)
            yield* Deferred.await(gate.gate)
          }
          embedCalls.push({ inputs: [...inputs], purpose, space })
          return inputs.map(vectorFor)
        }),
    })
    const replacements = [
      Global.node.replace(globalLayer(global, home)),
      RepoSearchEmbedding.node.replace(
        Layer.succeed(
          RepoSearchEmbedding.Service,
          RepoSearchEmbedding.Service.of({
            resolve: Effect.sync(() =>
              state.unavailable ? { unavailable: state.unavailable } : { embedder: embedder() },
            ),
          }),
        ),
      ),
      RepoSearch.signalsNode.replace(
        Layer.succeed(
          RepoSearch.Signals,
          RepoSearch.Signals.of({
            active: Effect.sync(() => {
              Queue.offerUnsafe(activeCalls, undefined)
              return new Set(state.active)
            }),
            started: Stream.fromQueue(started),
            memory: Effect.sync(() => {
              Queue.offerUnsafe(memoryCalls, undefined)
              return state.memory
            }),
          }),
        ),
      ),
      Watcher.node.replace(
        Layer.succeed(
          Watcher.Service,
          Watcher.Service.of({
            subscribe: (input, onReady = Effect.void) =>
              Effect.succeed(
                Stream.unwrap(
                  Effect.gen(function* () {
                    const updates = yield* Queue.make<Watcher.Update, Cause.Done>()
                    const watch: FakeWatch = {
                      path: input.path,
                      updates,
                      closed: yield* Deferred.make<void>(),
                      indexedBefore: rootCount(global) > 0,
                    }
                    yield* Effect.addFinalizer(() => Deferred.succeed(watch.closed, undefined))
                    yield* Queue.offer(watches, watch)
                    // An unavailable backend ends the stream without ever becoming ready.
                    if (state.watch === "unavailable") return Stream.empty
                    yield* onReady
                    return Stream.fromQueue(updates)
                  }),
                ),
              ),
          }),
        ),
      ),
    ]
    return { embedCalls, memoryCalls, activeCalls, watches, started, state, replacements }
  })

const globalLayer = (root: string, home?: string) =>
  Global.layerWith({
    ...(home ? { home } : {}),
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    bin: path.join(root, "cache", "bin"),
    log: path.join(root, "data", "log"),
    repos: path.join(root, "data", "repos"),
  })

const indexFile = (global: string) => path.join(global, "data", "repo-search", "index.sqlite")

// Oracle for storage claims: the real index file read through an independent connection.
const inspect = <A>(global: string, read: (db: Database) => A) => {
  const db = new Database(indexFile(global), { readonly: true })
  const result = read(db)
  db.close()
  return result
}
const rootCount = (global: string) =>
  existsSync(indexFile(global))
    ? inspect(global, (db) => (db.query("SELECT count(*) AS n FROM root").get() as { n: number }).n)
    : 0
const leases = (global: string) => {
  const directory = path.join(global, "state", "locks")
  return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".lock")) : []
}

const temp = (prefix: string) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(prefix)),
    (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
  ).pipe(Effect.map((dir) => dir.path))

const write = (root: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([file, content]) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await fs.writeFile(path.join(root, file), content)
      }),
    ),
  )

type Fakes = Effect.Success<ReturnType<typeof fakes>>

const withService = <A, E, R>(
  fake: Fakes,
  body: (service: RepoSearch.Interface, index: RepoSearchIndex.Interface) => Effect.Effect<A, E, R>,
  options?: RepoSearch.Options,
  extra: LayerNode.Replacements = [],
) =>
  Effect.gen(function* () {
    return yield* body(yield* RepoSearch.Service, yield* RepoSearchIndex.Service)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([RepoSearchIndex.node, options ? RepoSearch.configured(options) : RepoSearch.node]),
        [...fake.replacements, ...extra],
      ),
    ),
  )

/**
 * The real local source with a test hook run each time its inventory starts, such as holding it on a deferred or
 * advancing the test clock to stand in for a slow stat pass.
 */
const hooked = (before: Effect.Effect<void>): RepoSearch.Options => ({
  source: (input) =>
    RepoSearchSource.local(input).pipe(
      Effect.map((source) => ({ ...source, inventory: Stream.unwrap(Effect.as(before, source.inventory)) })),
    ),
})

/** A claim in its own closeable scope, as a Location holds one. */
const claim = (service: RepoSearch.Interface) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    return { scope, claim: yield* service.claim.pipe(Scope.provide(scope)) }
  })

const take = <A>(queue: Queue.Queue<A, never>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Queue.take(queue))

/**
 * Waits for `admissions` real memory-admission checks (one per non-empty pending batch; empty drains never invoke
 * admission), then confirms durable SQLite commit via the real index store's status. Only the polling sleep uses
 * the live clock so `RepoSearchIndex`'s `RcRef` idle timer stays on `TestClock`.
 */
const settled = (
  index: RepoSearchIndex.Interface,
  root: string,
  fake: Fakes,
  expected = 3,
  admissions = 1,
  space: RepoSearchStore.Space = { space: fake.state.space, dimensions: 3 },
) =>
  Effect.gen(function* () {
    if (admissions > 0) yield* take(fake.memoryCalls, admissions)
    const ref: RepoSearchStore.RootRef = { environment: "local", path: root }
    const deadline = Date.now() + 10_000
    for (;;) {
      const status = yield* Effect.scoped(Effect.flatMap(index.store, (store) => store.status(ref, space))).pipe(
        Effect.mapError((error) => new Error(error.message)),
      )
      const embeddings = status.embeddings
      if (embeddings && embeddings.embedded >= expected && embeddings.pending === 0 && embeddings.failed === 0) return
      if (embeddings && embeddings.failed > 0)
        return yield* Effect.fail(new Error(`background embedding recorded ${embeddings.failed} failed chunks`))
      if (Date.now() >= deadline)
        return yield* Effect.fail(
          new Error(
            `timed out waiting for ${expected} durable embeddings in ${space.space} (status: ${JSON.stringify(embeddings)})`,
          ),
        )
      yield* TestClock.withLive(Effect.sleep("5 millis"))
    }
  })

const documents = (fake: Fakes) =>
  fake.embedCalls.filter((entry) => entry.purpose === "document").flatMap((entry) => entry.inputs)

const search = (held: RepoSearch.Claim, root: string, query: string) =>
  held.search({ root, query, limit: 10, sessionID: SESSION })

describeLocal("RepoSearch service", () => {
  it.effect("watches before the first enumeration and re-embeds only a changed file after a watch event", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          const first = yield* search(held.claim, project, "password hash")
          expect(first.hits.map((hit) => hit.path)).toEqual(["src/auth.ts"])
          const watch = yield* Queue.take(fake.watches)
          expect(watch.path).toBe(project)
          expect(watch.indexedBefore).toBe(false)
          yield* settled(index, project, fake)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(documents(fake)).toHaveLength(3)

          yield* write(project, { "src/queue.ts": "export class JobQueue {\n  drain() {}\n}\n" })
          yield* Queue.offer(watch.updates, { path: path.join(project, "src/queue.ts"), type: "update" })
          yield* settled(index, project, fake)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(documents(fake).slice(3)).toEqual(["export class JobQueue {\n  drain() {}\n}\n"])

          const after = yield* search(held.claim, project, "drain")
          expect(after.hits[0]?.path).toBe("src/queue.ts")
          expect(after.coverage).toMatchObject({ state: "current", watch: "watching" })
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("pauses background embedding while no requesting Session is active and resumes when one starts", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.active.clear()
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          // The search itself still reconciles: it is waiting for the result.
          const first = yield* search(held.claim, project, "invoices")
          expect(first.hits.map((hit) => hit.path)).toEqual(["docs/billing.md"])
          // One activity check after the search's reconciliation finds nobody active.
          yield* take(fake.activeCalls, 1)
          expect(fake.embedCalls).toEqual([])
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)

          // A change while nobody is active only marks the root dirty: one activity check, no reconciliation.
          const watch = yield* Queue.take(fake.watches)
          yield* write(project, { "docs/billing.md": "# Refunds\n\nRefunds are issued within five days.\n" })
          yield* Queue.offer(watch.updates, { path: path.join(project, "docs/billing.md"), type: "update" })
          yield* take(fake.activeCalls, 1)
          expect(
            inspect(global, (db) => db.query("SELECT count(*) AS n FROM chunk_fts WHERE body LIKE '%Refunds%'").get()),
          ).toEqual({ n: 0 })

          fake.state.active.add(SESSION)
          yield* Queue.offer(fake.started, SESSION)
          yield* settled(index, project, fake)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(documents(fake)).toHaveLength(3)
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("stops at the memory floor with work pending, reports it, and retries only on the next search", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.memory = "memory floor: 12.0% available; requires at least 30% and 2 GiB"
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* search(held.claim, project, "invoices")
          // The drain after the search's reconciliation stops at its first admission check.
          yield* take(fake.memoryCalls, 1)
          const paused = yield* search(held.claim, project, "invoices")
          yield* take(fake.memoryCalls, 1)
          expect(fake.embedCalls).toEqual([])
          expect(paused.coverage.paused).toBe("memory floor: 12.0% available; requires at least 30% and 2 GiB")
          expect(paused.coverage.status.embeddings).toEqual({ embedded: 0, pending: 3, failed: 0 })

          // Nothing retries admission on a timer; the next search does.
          fake.state.memory = undefined
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          yield* search(held.claim, project, "invoices")
          yield* settled(index, project, fake)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(documents(fake)).toHaveLength(3)
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("never reuses vectors from a replaced model snapshot: a new space re-embeds every document", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* search(held.claim, project, "invoices")
          yield* settled(index, project, fake)
          expect(documents(fake)).toHaveLength(3)

          fake.state.space = "test-space/service-v2"
          // Hold the first new-space batch so this search observes the switch before anything is re-embedded.
          const gate = { entered: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() }
          fake.state.gate = gate
          const switched = yield* search(held.claim, project, "invoices")
          expect(switched.method).toBe("lexical")
          expect(switched.coverage.status.embeddings).toEqual({ embedded: 0, pending: 3, failed: 0 })
          fake.state.gate = undefined
          yield* Deferred.succeed(gate.gate, undefined)
          yield* settled(index, project, fake)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(documents(fake)).toHaveLength(6)
          expect(inspect(global, (db) => db.query("SELECT key FROM space ORDER BY id").all())).toEqual([
            { key: "test-space/service-v1" },
            { key: "test-space/service-v2" },
          ])
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("cancels in-flight background embedding with its claim, commits nothing, and resumes later", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      const gate = { entered: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() }
      fake.state.gate = gate
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* search(held.claim, project, "invoices")
          const watch = yield* Queue.take(fake.watches)
          yield* Deferred.await(gate.entered)
          // Disable or Location close: the claim's scope ends while a batch is in flight.
          yield* Scope.close(held.scope, Exit.void)
          expect(yield* Deferred.isDone(watch.closed)).toBe(true)
          expect(fake.embedCalls).toEqual([])
          fake.state.gate = undefined
          yield* Queue.clear(fake.memoryCalls)

          const next = yield* claim(service)
          const resumed = yield* search(next.claim, project, "invoices")
          expect(resumed.coverage.status.embeddings).toEqual({ embedded: 0, pending: 3, failed: 0 })
          yield* settled(index, project, fake)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(documents(fake)).toHaveLength(3)
          yield* Scope.close(next.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("re-resolves the model before every batch, so a drain never continues under a superseded space", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(
        project,
        Object.fromEntries(
          Array.from({ length: 12 }, (_, index) => [`docs/note-${index}.md`, `Distinct note ${index}\n`]),
        ),
      )
      const fake = yield* fakes(global)
      const gate = { entered: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() }
      fake.state.gate = gate
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* search(held.claim, project, "note")
          yield* Deferred.await(gate.entered)
          // The snapshot is replaced while the first batch (8 of 12 inputs) is in flight.
          fake.state.space = "test-space/service-v2"
          fake.state.gate = undefined
          yield* Deferred.succeed(gate.gate, undefined)
          // Three real batch admissions total (v1: 8; v2: 8 + 4) and no trailing empty admission check.
          yield* settled(index, project, fake, 12, 3)
          expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
          expect(fake.embedCalls.map((call) => [call.space, call.inputs.length])).toEqual([
            ["test-space/service-v1", 8],
            ["test-space/service-v2", 8],
            ["test-space/service-v2", 4],
          ])
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("rebuilds a held root that retention pruned after another root's reconciliation", () =>
    Effect.gen(function* () {
      const first = yield* temp("repo-search-svc-")
      const second = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(first, FILES)
      yield* write(second, { "README.md": "Deployment runbook for the staging cluster\n" })
      const fake = yield* fakes(global)
      yield* withService(fake, (service, index) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* search(held.claim, first, "invoices")
          yield* settled(index, first, fake)
          yield* TestClock.adjust("15 days")
          yield* search(held.claim, second, "runbook")
          expect(inspect(global, (db) => db.query("SELECT path FROM root").all())).toEqual([{ path: second }])
          const again = yield* search(held.claim, first, "invoices")
          expect({
            first: again.hits[0]?.path,
            state: again.coverage.state,
            files: again.coverage.status.files,
          }).toEqual({ first: "docs/billing.md", state: "current", files: 3 })
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("sees a Git info/exclude change on the next search, which no root watch reports", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, { "visible.md": "visible walrus\n", "other.md": "other notes\n" })
      const init = Bun.spawnSync(["git", "init", "--quiet", project])
      expect(init.exitCode).toBe(0)
      const fake = yield* fakes(global)
      fake.state.active.clear()
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          expect((yield* search(held.claim, project, "walrus")).hits.map((hit) => hit.path)).toEqual(["visible.md"])
          yield* write(project, { ".git/info/exclude": "visible.md\n" })
          const after = yield* search(held.claim, project, "walrus")
          expect({ hits: after.hits.map((hit) => hit.path), state: after.coverage.state }).toEqual({
            hits: [],
            state: "current",
          })
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("answers as warming once a reconciliation outlasts the wait, then current when it finishes", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.active.clear()
      const entered = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const hold = { first: true }
      const before = Effect.suspend(() => {
        if (!hold.first) return Effect.void
        hold.first = false
        return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate)))
      })
      yield* withService(
        fake,
        (service) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            const pending = yield* search(held.claim, project, "invoices").pipe(Effect.forkChild)
            // The search registered its wait before the worker started this inventory.
            yield* Deferred.await(entered)
            yield* TestClock.adjust(RepoSearch.RECONCILE_WAIT)
            const warming = yield* Fiber.join(pending)
            expect({ state: warming.coverage.state, hits: warming.hits }).toEqual({ state: "warming", hits: [] })
            yield* Deferred.succeed(gate, undefined)
            const current = yield* search(held.claim, project, "invoices")
            expect({ state: current.coverage.state, first: current.hits[0]?.path }).toEqual({
              state: "current",
              first: "docs/billing.md",
            })
            yield* Scope.close(held.scope, Exit.void)
          }),
        hooked(before),
      )
    }),
  )

  it.effect(
    "reuses a large root's complete scan for 30 seconds, labels its age, and lets a watch event override it",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, FILES)
        const fake = yield* fakes(global)
        fake.state.active.clear()
        const passes = { count: 0, slow: false }
        // Stands in for a large root: each name and stat pass takes 200 ms of (test) time.
        const before = Effect.suspend(() => {
          passes.count++
          return passes.slow ? TestClock.adjust("200 millis") : Effect.void
        })
        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              yield* search(held.claim, project, "invoices")
              passes.slow = true
              // A pass that hashed nothing measures the root as large.
              const measured = yield* search(held.claim, project, "invoices")
              expect([passes.count, measured.coverage.reused]).toEqual([2, undefined])

              yield* TestClock.adjust("10 seconds")
              const reused = yield* search(held.claim, project, "invoices")
              expect([passes.count, reused.coverage.reused, reused.coverage.state]).toEqual([
                2,
                { ageMs: 10_000 },
                "current",
              ])

              const watch = yield* Queue.take(fake.watches)
              yield* Queue.offer(watch.updates, { path: path.join(project, "src/queue.ts"), type: "update" })
              yield* take(fake.activeCalls, 1)
              const invalidated = yield* search(held.claim, project, "invoices")
              expect([passes.count, invalidated.coverage.reused]).toEqual([3, undefined])

              yield* TestClock.adjust("31 seconds")
              const expired = yield* search(held.claim, project, "invoices")
              expect([passes.count, expired.coverage.reused]).toEqual([4, undefined])

              // Inside the reuse window, a root whose rows are gone from the index is rebuilt, not answered empty.
              const db = new Database(indexFile(global))
              db.run("DELETE FROM file")
              db.run("DELETE FROM root")
              db.close()
              const rebuilt = yield* search(held.claim, project, "invoices")
              expect([
                passes.count,
                rebuilt.coverage.status.files,
                rebuilt.hits[0]?.path,
                rebuilt.coverage.reused,
              ]).toEqual([5, 3, "docs/billing.md", undefined])
              yield* Scope.close(held.scope, Exit.void)
            }),
          hooked(before),
        )
      }),
  )

  it.effect("drops current and reused coverage when a watch invalidates a reused query in flight", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      const passes = { count: 0, slow: false }
      const before = Effect.suspend(() => {
        passes.count++
        return passes.slow ? TestClock.adjust("200 millis") : Effect.void
      })
      yield* withService(
        fake,
        (service, index) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            yield* search(held.claim, project, "invoices")
            yield* settled(index, project, fake)
            fake.state.active.clear()
            yield* Queue.clear(fake.activeCalls)
            passes.slow = true
            yield* search(held.claim, project, "invoices")
            yield* take(fake.activeCalls, 1)
            const control = yield* search(held.claim, project, "invoices")
            expect([passes.count, control.coverage.state, control.coverage.reused]).toEqual([
              2,
              "current",
              { ageMs: 0 },
            ])
            yield* take(fake.activeCalls, 1)

            const gate = { entered: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() }
            fake.state.queryGate = gate
            const pending = yield* search(held.claim, project, "invoices").pipe(Effect.forkChild)
            yield* Deferred.await(gate.entered)
            expect(passes.count).toBe(2)
            const watch = yield* Queue.take(fake.watches)
            yield* write(project, { "docs/billing.md": "# Refunds\n\nRefunds are processed on request.\n" })
            yield* Queue.clear(fake.activeCalls)
            yield* Queue.offer(watch.updates, { path: path.join(project, "docs/billing.md"), type: "update" })
            yield* take(fake.activeCalls, 1)
            yield* Deferred.succeed(gate.gate, undefined)
            const invalidated = yield* Fiber.join(pending)
            // Oracle: a watched change after the reuse decision makes the old answer's freshness unknown.
            expect(invalidated.coverage.state).toBe("stale")
            expect(invalidated.coverage.reused).toBeUndefined()
            expect(passes.count).toBe(2)

            fake.state.queryGate = undefined
            const fresh = yield* search(held.claim, project, "refunds")
            expect(fresh.coverage.state).toBe("current")
            expect(fresh.coverage.reused).toBeUndefined()
            expect(fresh.hits[0]?.path).toBe("docs/billing.md")
            expect(passes.count).toBe(3)
            yield* Scope.close(held.scope, Exit.void)
          }),
        hooked(before),
      )
    }),
  )

  it.effect("invalidates a large root on an ambiguous directory event with an excluded-looking filename", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const moved = yield* temp("repo-search-moved-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, { ...FILES, "app.env.production/notes.md": "Distinct walrus notes\n" })
      const fake = yield* fakes(global)
      fake.state.active.clear()
      const passes = { count: 0, slow: false }
      const before = Effect.suspend(() => {
        passes.count++
        return passes.slow ? TestClock.adjust("200 millis") : Effect.void
      })
      yield* withService(
        fake,
        (service) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            yield* search(held.claim, project, "walrus")
            passes.slow = true
            yield* search(held.claim, project, "walrus")
            const control = yield* search(held.claim, project, "walrus")
            expect([passes.count, control.hits[0]?.path, control.coverage.reused]).toEqual([
              2,
              "app.env.production/notes.md",
              { ageMs: 0 },
            ])
            yield* Effect.promise(() => fs.rename(path.join(project, "app.env.production"), path.join(moved, "notes")))
            const watch = yield* Queue.take(fake.watches)
            // The Node backend can name only the moved directory, not the eligible file underneath it.
            yield* Queue.offer(watch.updates, { path: path.join(project, "app.env.production"), type: "update" })
            yield* drain
            const removed = yield* search(held.claim, project, "walrus")
            expect(removed.hits).toEqual([])
            expect(removed.coverage.reused).toBeUndefined()
            expect(removed.coverage.state).toBe("current")
            expect(passes.count).toBe(3)
            yield* Scope.close(held.scope, Exit.void)
          }),
        hooked(before),
      )
    }),
  )

  it.effect(
    "keeps missing-root recovery within one monotonic budget when wall time rolls back during a reused query",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, FILES)
        const fake = yield* fakes(global)
        fake.state.active.clear()
        fake.state.unavailable = "no model"
        const base = yield* Clock.Clock
        const fault = { armed: false, wallOffset: 0 }
        const clock: Clock.Clock = {
          ...base,
          currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + fault.wallOffset,
          currentTimeMillis: Effect.map(base.currentTimeMillis, (now) => now + fault.wallOffset),
          currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(fault.wallOffset) * 1_000_000n,
          currentTimeNanos: Effect.map(base.currentTimeNanos, (now) => now + BigInt(fault.wallOffset) * 1_000_000n),
        }
        const prunedDuringQuery = RepoSearchIndex.node.replace(
          RepoSearchIndex.node.mapLayer((layer) =>
            Layer.effect(
              RepoSearchIndex.Service,
              Effect.map(RepoSearchIndex.Service, (index) =>
                RepoSearchIndex.Service.of({
                  filename: index.filename,
                  store: Effect.map(index.store, (store) => ({
                    ...store,
                    search: (input) =>
                      Effect.gen(function* () {
                        if (fault.armed) {
                          fault.armed = false
                          yield* TestClock.adjust("2 seconds")
                          fault.wallOffset = -60_000
                          const db = new Database(indexFile(global))
                          db.run("DELETE FROM file")
                          db.run("DELETE FROM root")
                          db.close()
                        }
                        return yield* store.search(input)
                      }),
                  })),
                }),
              ),
            ).pipe(Layer.provide(layer)),
          ),
        )
        const passes = { count: 0, slow: false, hold: false }
        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const before = Effect.suspend(() => {
          passes.count++
          if (passes.hold) return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate)))
          return passes.slow ? TestClock.adjust("200 millis") : Effect.void
        })
        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              yield* search(held.claim, project, "invoices")
              passes.slow = true
              yield* search(held.claim, project, "invoices")
              const control = yield* search(held.claim, project, "invoices")
              expect([passes.count, control.coverage.reused]).toEqual([2, { ageMs: 0 }])
              passes.hold = true
              fault.armed = true
              const started = yield* Clock.monotonicTimeNanos
              const pending = yield* search(held.claim, project, "invoices").pipe(Effect.forkChild)
              yield* Deferred.await(entered)
              expect(fault.wallOffset).toBe(-60_000)
              yield* TestClock.adjust("3 seconds")
              const completed = yield* TestClock.withLive(Effect.timeoutOption(Fiber.join(pending), "500 millis"))
              // Oracle: 2s in the query leaves only 3s for recovery, regardless of Unix time correction.
              expect(Option.isSome(completed)).toBe(true)
              if (Option.isNone(completed)) return
              expect((yield* Clock.monotonicTimeNanos) - started).toBe(5_000_000_000n)
              expect(completed.value.coverage.state).toBe("warming")
              expect(completed.value.coverage.reused).toBeUndefined()
              expect(passes.count).toBe(3)
              yield* Scope.close(held.scope, Exit.void)
            }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
          hooked(before),
          [prunedDuringQuery],
        ).pipe(Effect.provideService(Clock.Clock, clock))
      }),
  )

  it.effect("reports partial content coverage for unreadable files in a complete enumeration, then recovers", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.active.clear()
      const fault = { unreadable: false }
      yield* withService(
        fake,
        (service) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            const initial = yield* search(held.claim, project, "invoices")
            expect(initial.coverage.state).toBe("current")
            yield* write(project, { "docs/billing.md": "# Refunds\n\nRefunds are processed on request.\n" })
            fault.unreadable = true
            const partial = yield* search(held.claim, project, "invoices")
            // Oracle: traversal completed, but retained old content cannot be advertised as fully current.
            expect(partial.coverage).toMatchObject({
              state: "partial",
              status: { scan: "complete", files: 3, unreadable: 1 },
            })
            expect(partial.coverage.status.scanError).toBeUndefined()
            expect(partial.hits[0]?.path).toBe("docs/billing.md")
            fault.unreadable = false
            const recovered = yield* search(held.claim, project, "refunds")
            expect(recovered.coverage).toMatchObject({ state: "current", status: { scan: "complete", unreadable: 0 } })
            expect(recovered.hits[0]?.path).toBe("docs/billing.md")
            yield* Scope.close(held.scope, Exit.void)
          }),
        {
          source: (input) =>
            RepoSearchSource.local(input).pipe(
              Effect.map((source) => ({
                ...source,
                read: (relative) =>
                  fault.unreadable && relative === "docs/billing.md"
                    ? Stream.fail(new RepoSearchSource.ReadError({ path: relative, message: "fixture read refused" }))
                    : source.read(relative),
              })),
            ),
        },
      )
    }),
  )

  it.effect(
    "indexes every file of a large root on the first pass",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        const count = 2_500
        yield* write(
          project,
          Object.fromEntries(
            Array.from({ length: count }, (_, index) => [
              `pkg-${index % 50}/src/module-${index}.ts`,
              `export const value${index} = "module ${index} of the large fixture"\n`,
            ]),
          ),
        )
        const fake = yield* fakes(global)
        fake.state.active.clear()
        yield* withService(fake, (service) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            const first = yield* search(held.claim, project, "module 2499")
            expect({
              scan: first.coverage.status.scan,
              files: first.coverage.status.files,
              state: first.coverage.state,
            }).toEqual({ scan: "complete", files: count, state: "current" })
            expect(inspect(global, (db) => db.query("SELECT count(*) AS n FROM file").get())).toEqual({ n: count })
            yield* Scope.close(held.scope, Exit.void)
          }),
        )
      }),
    60_000,
  )

  it.effect("refuses credential directories as roots and never ingests credential trees or environment files", () =>
    Effect.gen(function* () {
      const global = yield* temp("repo-search-global-")
      const home = yield* temp("repo-search-home-")
      // Synthetic secrets only.
      yield* write(home, {
        ".docker/config.json": '{"auths":{"registry.example":{"auth":"SYNTHETIC_SECRET_DOCKER"}}}\n',
        ".config/gh/hosts.yml": "github.com:\n    oauth_token: SYNTHETIC_SECRET_GH\n",
        ".config/tool/settings.json": '{"theme":"dark settings"}\n',
        "repo/app.env.production": "DATABASE_PASSWORD=SYNTHETIC_SECRET_ENV\n",
        "repo/config/.env.local": "TOKEN=SYNTHETIC_SECRET_LOCAL\n",
        "repo/app.env.example": "DATABASE_PASSWORD=example settings\n",
        "repo/src/env.ts": "export const settings = process.env\n",
        "repo/deploy/.docker/config.json": '{"auths":{"x":{"auth":"SYNTHETIC_SECRET_NESTED"}}}\n',
      })
      const fake = yield* fakes(global, home)
      fake.state.active.clear()
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          const refused = yield* Effect.forEach(
            [path.join(home, ".docker"), path.join(home, ".config", "gh")],
            (root) => search(held.claim, root, "SYNTHETIC_SECRET_DOCKER").pipe(Effect.flip),
          )
          expect(refused.map((error) => [error.reason, error.message.includes("credential directory")])).toEqual([
            ["rejected", true],
            ["rejected", true],
          ])
          // A parent of a credential tree is searchable without it.
          const config = yield* search(held.claim, path.join(home, ".config"), "settings")
          expect(config.hits.map((hit) => hit.path)).toEqual(["tool/settings.json"])
          const repo = yield* search(held.claim, path.join(home, "repo"), "settings")
          expect(repo.hits.map((hit) => hit.path).sort()).toEqual(["app.env.example", "src/env.ts"])
          expect(
            inspect(global, (db) => ({
              files: (db.query("SELECT path FROM file ORDER BY path").all() as Array<{ path: string }>).map(
                (row) => row.path,
              ),
              secrets: db.query("SELECT count(*) AS n FROM chunk_fts WHERE body LIKE '%SYNTHETIC_SECRET%'").get(),
            })),
          ).toEqual({ files: ["app.env.example", "src/env.ts", "tool/settings.json"], secrets: { n: 0 } })
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("labels a lost watch stale and reconciles on the next search", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* search(held.claim, project, "invoices")
          const watch = yield* Queue.take(fake.watches)
          yield* Queue.end(watch.updates)
          yield* Deferred.await(watch.closed)
          // Changed without any event: only a reconciliation can see it.
          yield* write(project, { "docs/billing.md": "# Refunds\n\nRefunds are issued within five days.\n" })
          const result = yield* search(held.claim, project, "refunds")
          expect(result.hits.map((hit) => hit.path)).toEqual(["docs/billing.md"])
          expect(result.coverage).toMatchObject({ state: "stale", watch: "lost" })
          // Every later search keeps reconciling while nothing watches the root.
          yield* write(project, { "docs/billing.md": "# Credits\n\nCredits expire after a year.\n" })
          const credits = yield* search(held.claim, project, "credits")
          expect(credits.hits[0]).toMatchObject({
            path: "docs/billing.md",
            text: expect.stringContaining("Credits expire"),
          })
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("never waits on a watch that cannot start", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.watch = "unavailable"
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          const result = yield* search(held.claim, project, "invoices")
          expect(result.hits.map((hit) => hit.path)).toEqual(["docs/billing.md"])
          expect(result.coverage).toMatchObject({ state: "stale", watch: "unavailable" })
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("keeps unreadable subtrees searchable and reports a partial scan instead of sweeping them", () =>
    Effect.gen(function* () {
      if (!posixUser) return
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, { ...FILES, "private/notes.md": "Quarterly roadmap notes\n" })
      const fake = yield* fakes(global)
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          expect((yield* search(held.claim, project, "roadmap")).hits.map((hit) => hit.path)).toEqual([
            "private/notes.md",
          ])
          const watch = yield* Queue.take(fake.watches)
          yield* Effect.acquireRelease(
            Effect.promise(() => fs.chmod(path.join(project, "private"), 0o000)),
            () => Effect.promise(() => fs.chmod(path.join(project, "private"), 0o755)),
          )
          yield* Queue.offer(watch.updates, { path: path.join(project, "private"), type: "update" })
          const result = yield* search(held.claim, project, "roadmap")
          expect(result.coverage.state).toBe("partial")
          expect(result.coverage.status.scan).toBe("partial")
          // The previously indexed file under the unreadable directory is not treated as deleted.
          expect(result.hits[0]?.path).toBe("private/notes.md")
          expect(result.coverage.status.files).toBe(4)
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("shares one index, one watch per root and one owner lease across claims, released after idle", () =>
    Effect.gen(function* () {
      const first = yield* temp("repo-search-svc-")
      const second = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(first, FILES)
      yield* write(second, { "README.md": "Deployment runbook for the staging cluster\n" })
      const fake = yield* fakes(global)
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const one = yield* claim(service)
          const two = yield* claim(service)
          yield* search(one.claim, first, "invoices")
          yield* search(two.claim, first, "invoices")
          yield* search(two.claim, second, "runbook")
          const watched = [yield* Queue.take(fake.watches), yield* Queue.take(fake.watches)]
          expect(watched.map((watch) => watch.path).sort()).toEqual([first, second].sort())
          expect(yield* Queue.size(fake.watches)).toBe(0)
          expect(inspect(global, (db) => db.query("SELECT path FROM root ORDER BY path").all())).toEqual(
            [first, second].sort().map((root) => ({ path: root })),
          )
          expect(leases(global)).toHaveLength(1)

          // The first root stays watched while either claim holds it.
          yield* Scope.close(one.scope, Exit.void)
          expect(yield* Deferred.isDone(watched.find((watch) => watch.path === first)!.closed)).toBe(false)
          yield* Scope.close(two.scope, Exit.void)
          yield* Effect.forEach(watched, (watch) => Deferred.await(watch.closed), { discard: true })

          // The lease and connection outlive their last borrower only for the idle period.
          yield* TestClock.adjust("59 seconds")
          expect(leases(global)).toHaveLength(1)
          yield* advance(() => leases(global).length === 0)

          // A later search reopens a fresh store rather than reusing the closed one.
          const three = yield* claim(service)
          expect((yield* search(three.claim, second, "runbook")).hits.map((hit) => hit.path)).toEqual(["README.md"])
          yield* Scope.close(three.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("refuses implicit home sweeps and OpenCode runtime roots, but allows its repository checkouts", () =>
    Effect.gen(function* () {
      const global = yield* temp("repo-search-global-")
      // A home directory that does not itself hold the runtime directories, so only the home rule refuses it.
      const home = yield* temp("repo-search-home-")
      yield* write(home, { "notes.md": "Personal overview\n", "project/README.md": "Project overview\n" })
      const checkout = path.join(global, "data", "repos", "github.com", "acme", "app")
      const worktree = path.join(global, "data", "worktree", "feature")
      yield* write(checkout, { "README.md": "Acme application overview\n" })
      yield* write(worktree, { "README.md": "Feature branch overview\n" })
      yield* write(path.join(global, "data"), { "storage/session.json": '{"secret":"overview"}\n' })
      const fake = yield* fakes(global, home)
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          const refused = yield* Effect.forEach(
            [path.join(global, "data"), path.join(global, "data", "storage"), global, home, "/"],
            (root) => search(held.claim, root, "overview").pipe(Effect.flip),
          )
          expect(refused.map((error) => error.reason)).toEqual([
            "rejected",
            "rejected",
            "rejected",
            "rejected",
            "rejected",
          ])
          expect(refused[3]!.message).toContain("contains the home directory")
          expect(yield* Queue.size(fake.watches)).toBe(0)
          expect(existsSync(indexFile(global))).toBe(false)

          expect((yield* search(held.claim, checkout, "overview")).hits.map((hit) => hit.path)).toEqual(["README.md"])
          expect((yield* search(held.claim, worktree, "overview")).hits.map((hit) => hit.path)).toEqual(["README.md"])
          // A project inside the home directory is an explicit selection, not a sweep.
          expect(
            (yield* search(held.claim, path.join(home, "project"), "overview")).hits.map((hit) => hit.path),
          ).toEqual(["README.md"])
          yield* Scope.close(held.scope, Exit.void)
        }),
      )
    }),
  )

  it.effect("refuses a closed claim before any index work", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      yield* withService(fake, (service) =>
        Effect.gen(function* () {
          const held = yield* claim(service)
          yield* Scope.close(held.scope, Exit.void)
          const error = yield* search(held.claim, project, "invoices").pipe(Effect.flip)
          expect(error.reason).toBe("disabled")
          expect(yield* Queue.size(fake.watches)).toBe(0)
          expect(existsSync(indexFile(global))).toBe(false)
        }),
      )
    }),
  )

  it.effect(
    "marks a complete watched root stale on reconcile failure without mislabeling embedding as paused, then recovers",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, FILES)
        const fake = yield* fakes(global)
        fake.state.active.clear()
        const fault = { armReconcile: false, failNextBorrow: false }
        const faultyIndex = RepoSearchIndex.node.replace(
          RepoSearchIndex.node.mapLayer((base) =>
            Layer.effect(
              RepoSearchIndex.Service,
              Effect.map(RepoSearchIndex.Service, (service) =>
                RepoSearchIndex.Service.of({
                  filename: service.filename,
                  store: Effect.gen(function* () {
                    if (fault.failNextBorrow) {
                      fault.failNextBorrow = false
                      return yield* new RepoSearchIndex.UnavailableError({
                        reason: "busy",
                        message: "index lease temporarily busy",
                      })
                    }
                    const store = yield* service.store
                    return {
                      ...store,
                      touch: (root) =>
                        store.touch(root).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              if (!fault.armReconcile) return
                              fault.armReconcile = false
                              fault.failNextBorrow = true
                            }),
                          ),
                        ),
                    }
                  }),
                }),
              ),
            ).pipe(Layer.provide(base)),
          ),
        )

        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              const initial = yield* search(held.claim, project, "invoices")
              expect(initial.coverage.state).toBe("current")

              yield* write(project, { "docs/refunds.md": "# Refunds\n\nRefunds are processed within five days.\n" })
              fault.armReconcile = true
              const failed = yield* search(held.claim, project, "invoices")
              expect(failed.coverage.state).toBe("stale")
              expect(failed.coverage.watch).toBe("watching")
              expect(failed.coverage.paused).toBeUndefined()
              expect(failed.coverage.reconcileError).toBe("index lease temporarily busy")

              const recovered = yield* search(held.claim, project, "refunds")
              expect(recovered.coverage.state).toBe("current")
              expect(recovered.coverage.reconcileError).toBeUndefined()
              expect(recovered.hits[0]?.path).toBe("docs/refunds.md")
              yield* Scope.close(held.scope, Exit.void)
            }),
          undefined,
          [faultyIndex],
        )
      }),
  )

  it.effect("forces a fresh pass instead of emitting a negative reused age when the clock steps backwards", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.active.clear()
      const passes = { count: 0, slow: false }
      const before = Effect.suspend(() => {
        passes.count++
        return passes.slow ? TestClock.adjust("200 millis") : Effect.void
      })
      yield* TestClock.setTime(100_000)
      yield* withService(
        fake,
        (service) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            yield* search(held.claim, project, "invoices")
            passes.slow = true
            // Measure as a large root at t = 100_200.
            yield* search(held.claim, project, "invoices")
            expect(passes.count).toBe(2)

            yield* TestClock.adjust("5 seconds")
            const reused = yield* search(held.claim, project, "invoices")
            expect([passes.count, reused.coverage.reused]).toEqual([2, { ageMs: 5_000 }])

            // Clock steps backwards before scannedAt: must re-reconcile and never report a negative age.
            yield* TestClock.setTime(50_000)
            const afterStepBack = yield* search(held.claim, project, "invoices")
            expect([passes.count, afterStepBack.coverage.reused, afterStepBack.coverage.state]).toEqual([
              3,
              undefined,
              "current",
            ])
            yield* Scope.close(held.scope, Exit.void)
          }),
        hooked(before),
      )
    }),
  )

  it.effect(
    "clears a prior memory pause once a resumed batch is in flight, while keeping a genuinely active pause",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, FILES)
        const fake = yield* fakes(global)
        const passes = { slow: false }
        const before = Effect.suspend(() => (passes.slow ? TestClock.adjust("200 millis") : Effect.void))
        const lowMemory = "memory floor: 12.0% available; requires at least 30% and 2 GiB"
        fake.state.memory = lowMemory
        yield* withService(
          fake,
          (service, index) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              // Initial scan + slow measurement so later searches can inspect live state without blocking on reconcile.
              yield* search(held.claim, project, "invoices")
              yield* take(fake.memoryCalls, 1)
              passes.slow = true
              const stillPaused = yield* search(held.claim, project, "invoices")
              yield* take(fake.memoryCalls, 1)
              expect(stillPaused.coverage.paused).toBe(lowMemory)

              // Memory recovers and the resumed batch stalls in flight: stale pause must already be cleared.
              const gate = { entered: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() }
              fake.state.memory = undefined
              fake.state.gate = gate
              yield* Queue.offer(fake.started, SESSION)
              yield* Deferred.await(gate.entered)

              const inFlight = yield* search(held.claim, project, "invoices")
              expect(inFlight.coverage.paused).toBeUndefined()

              fake.state.gate = undefined
              yield* Deferred.succeed(gate.gate, undefined)
              yield* settled(index, project, fake)
              expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
              expect(documents(fake)).toHaveLength(3)
              yield* Scope.close(held.scope, Exit.void)
            }),
          hooked(before),
        )
      }),
  )

  it.effect("clears a missing-model pause once the model returns without erasing a valid low-memory pause", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      const passes = { slow: false }
      const before = Effect.suspend(() => (passes.slow ? TestClock.adjust("200 millis") : Effect.void))
      const missingModel = "local embedding model snapshot /models/arctic is missing tokenizer.json"
      const lowMemory = "memory floor: 15.0% available; requires at least 30% and 2 GiB"
      fake.state.unavailable = missingModel
      yield* withService(
        fake,
        (service, index) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            yield* search(held.claim, project, "invoices")
            passes.slow = true
            // Second pass measures the root as large and observes the missing-model pause set by the first cycle.
            const whileMissing = yield* search(held.claim, project, "invoices")
            expect(whileMissing.coverage.paused).toBe(missingModel)

            // Snapshot returns; even before a background batch finishes (reused scan), the stale missing-model pause clears.
            const gate = { entered: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() }
            fake.state.unavailable = undefined
            fake.state.gate = gate
            const restored = yield* search(held.claim, project, "invoices")
            expect(restored.coverage.paused).toBeUndefined()

            // Release the batch into low-memory admission next: first let current batch finish, then add a new file under low memory.
            fake.state.gate = undefined
            yield* Deferred.succeed(gate.gate, undefined)
            yield* settled(index, project, fake)
            expect(yield* Queue.size(fake.memoryCalls)).toBe(0)

            const watch = yield* Queue.take(fake.watches)
            fake.state.memory = lowMemory
            yield* write(project, { "docs/extra.md": "# Extra\n\nExtra billing notes.\n" })
            yield* Queue.offer(watch.updates, { path: path.join(project, "docs/extra.md"), type: "create" })
            yield* take(fake.memoryCalls, 1)

            // Model still resolves on search, so a valid low-memory pause must NOT be erased.
            const stillLowMemory = yield* search(held.claim, project, "extra")
            expect(stillLowMemory.coverage.paused).toBe(lowMemory)
            yield* Scope.close(held.scope, Exit.void)
          }),
        hooked(before),
      )
    }),
  )

  it.effect(
    "pauses a background lexical scan once the requesting Session goes idle after warming, then resumes on Started without rehashing committed files",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        const initialFiles = {
          "a.md": "alpha baseline document\n",
          "b.md": "bravo baseline document\n",
          "c.md": "charlie baseline document\n",
        }
        yield* write(project, initialFiles)
        const fake = yield* fakes(global)
        fake.state.unavailable = "no model"

        const reads: Record<string, number> = {}
        let armed = false
        let gating = false
        let firstPath: string | undefined
        let inventoryDone = false
        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const options: RepoSearch.Options = {
          source: (input) =>
            RepoSearchSource.local(input).pipe(
              Effect.map((source) => ({
                ...source,
                inventory: Stream.unwrap(
                  Effect.sync(() => {
                    if (!armed) return source.inventory
                    inventoryDone = false
                    return source.inventory.pipe(
                      Stream.ensuring(
                        Effect.sync(() => {
                          inventoryDone = true
                        }),
                      ),
                    )
                  }),
                ),
                read: (relative) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      if (!armed) return source.read(relative)
                      reads[relative] = (reads[relative] ?? 0) + 1
                      if (firstPath === undefined) firstPath = relative
                      if (gating && relative !== firstPath && reads[relative] === 1) {
                        yield* Deferred.succeed(entered, undefined)
                        yield* Deferred.await(gate)
                      }
                      return source.read(relative)
                    }),
                  ),
              })),
            ),
        }

        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              const first = yield* search(held.claim, project, "baseline")
              expect(first.coverage).toMatchObject({ state: "current", status: { files: 3, scan: "complete" } })
              const beforeDocs = fileDocIDs(global)

              const updatedFiles: Record<string, string> = {
                "a.md": "alpha UPDATED_MARKER_A extended content\n",
                "b.md": "bravo UPDATED_MARKER_B extended content\n",
                "c.md": "charlie UPDATED_MARKER_C extended content\n",
              }
              yield* write(project, updatedFiles)
              armed = true
              gating = true

              const pending = yield* search(held.claim, project, "UPDATED_MARKER_A").pipe(Effect.forkChild)
              // By the time the second distinct file starts reading, `firstPath` is committed (2 reads).
              yield* Deferred.await(entered)
              yield* TestClock.adjust(RepoSearch.RECONCILE_WAIT)
              const warming = yield* Fiber.join(pending)
              expect(warming.coverage.state).toBe("warming")

              // Session goes idle before releasing the gate; remaining files must not finish indexing or prune.
              fake.state.active.clear()
              yield* Deferred.succeed(gate, undefined)
              yield* advance(() => {
                const row = rootRow(global, first.root)
                return inventoryDone && (row?.scan === "complete" || row?.scan_error?.startsWith("paused:") === true)
              })

              const pausedRow = rootRow(global, first.root)
              expect(pausedRow?.scan).toBe("partial")
              expect(pausedRow?.scan_error).toBe(`paused: ${RepoSearch.IDLE}`)
              expect(firstPath).toBeDefined()
              expect(reads[firstPath!]).toBe(2)

              const others = (["a.md", "b.md", "c.md"] as const).filter((file) => file !== firstPath)
              const pausedDocs = fileDocIDs(global)
              expect(pausedDocs[firstPath!]).not.toBe(beforeDocs[firstPath!])
              for (const file of others) {
                expect(reads[file] ?? 0).toBeLessThanOrEqual(1)
                expect(pausedDocs[file]).toBe(beforeDocs[file])
                const marker = `UPDATED_MARKER_${file[0]!.toUpperCase()}`
                expect(
                  inspect(global, (db) =>
                    db.query("SELECT count(*) AS n FROM chunk_fts WHERE body LIKE ?").get(`%${marker}%`),
                  ),
                ).toEqual({ n: 0 })
              }
              expect(inspect(global, (db) => db.query("SELECT count(*) AS n FROM file").get())).toEqual({ n: 3 })
              // 3 Phase A documents + firstPath's new document = 4; old document survives because prune did not run.
              expect(inspect(global, (db) => db.query("SELECT count(*) AS n FROM document").get())).toEqual({ n: 4 })
              expect(fake.embedCalls).toEqual([])
              expect(yield* Queue.size(fake.memoryCalls)).toBe(0)

              // Started resumes and completes without re-reading the already-committed firstPath.
              const readsBeforeResume = { ...reads }
              gating = false
              fake.state.active.add(SESSION)
              yield* Queue.offer(fake.started, SESSION)
              // The complete inventory is published before its following prune transaction commits.
              // Wait for both observable completion conditions before asserting the retained document count.
              yield* advance(
                () =>
                  rootRow(global, first.root)?.scan === "complete" &&
                  (inspect(global, (db) => db.query("SELECT count(*) AS n FROM document").get()) as { n: number }).n ===
                    3,
              )

              expect(reads[firstPath!]).toBe(2)
              for (const file of others) expect((reads[file] ?? 0) - (readsBeforeResume[file] ?? 0)).toBe(2)
              expect(inspect(global, (db) => db.query("SELECT count(*) AS n FROM document").get())).toEqual({ n: 3 })
              const resumed = yield* search(held.claim, project, `UPDATED_MARKER_${others[0]![0]!.toUpperCase()}`)
              expect(resumed.coverage.state).toBe("current")
              expect(resumed.hits[0]?.path).toBe(others[0])
              yield* Scope.close(held.scope, Exit.void)
            }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
          options,
        )
      }),
  )

  it.effect(
    "pauses mid-read inside a ~1 MiB file when the requesting Session goes idle after warming, then resumes cleanly",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, { "a.md": "alpha small baseline\n", "big.md": "big old baseline\n" })
        const fake = yield* fakes(global)
        fake.state.unavailable = "no model"

        let armed = false
        let gating = false
        let bigPieces = 0
        let inventoryDone = false
        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const options: RepoSearch.Options = {
          source: (input) =>
            RepoSearchSource.local(input).pipe(
              Effect.map((source) => ({
                ...source,
                inventory: Stream.unwrap(
                  Effect.sync(() => {
                    if (!armed) return source.inventory
                    inventoryDone = false
                    return source.inventory.pipe(
                      Stream.ensuring(
                        Effect.sync(() => {
                          inventoryDone = true
                        }),
                      ),
                    )
                  }),
                ),
                read: (relative) => {
                  if (!armed || relative !== "big.md") return source.read(relative)
                  return source.read(relative).pipe(
                    Stream.tap(() =>
                      Effect.gen(function* () {
                        bigPieces++
                        if (gating && bigPieces === 1) {
                          yield* Deferred.succeed(entered, undefined)
                          yield* Deferred.await(gate)
                        }
                      }),
                    ),
                  )
                },
              })),
            ),
        }

        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              const first = yield* search(held.claim, project, "baseline")
              expect(first.coverage).toMatchObject({ state: "current", status: { files: 2 } })
              const beforeBigDoc = fileDocIDs(global)["big.md"]

              // ~1.05 MiB (~17 x 64 KiB read pieces): entry-only pause checks would still read every piece.
              const largeBody = `HUGE_FRESH_LINE ${"z".repeat(100)}\n`.repeat(9_000)
              yield* write(project, { "big.md": largeBody })
              armed = true
              gating = true

              const pending = yield* search(held.claim, project, "HUGE_FRESH_LINE").pipe(Effect.forkChild)
              yield* Deferred.await(entered)
              yield* TestClock.adjust(RepoSearch.RECONCILE_WAIT)
              const warming = yield* Fiber.join(pending)
              expect(warming.coverage.state).toBe("warming")

              fake.state.active.clear()
              yield* Deferred.succeed(gate, undefined)
              yield* advance(() => {
                const row = rootRow(global, first.root)
                return inventoryDone && (row?.scan === "complete" || row?.scan_error?.startsWith("paused:") === true)
              })

              const pausedRow = rootRow(global, first.root)
              expect(pausedRow?.scan).toBe("partial")
              expect(pausedRow?.scan_error).toBe(`paused: ${RepoSearch.IDLE}`)
              expect(pausedRow?.unreadable).toBe(0)
              expect(bigPieces).toBeLessThanOrEqual(2)
              expect(fileDocIDs(global)["big.md"]).toBe(beforeBigDoc)
              expect(
                inspect(global, (db) =>
                  db.query("SELECT count(*) AS n FROM chunk_fts WHERE body LIKE '%HUGE_FRESH_LINE%'").get(),
                ),
              ).toEqual({ n: 0 })

              gating = false
              fake.state.active.add(SESSION)
              yield* Queue.offer(fake.started, SESSION)
              yield* advance(() => rootRow(global, first.root)?.scan === "complete")

              const resumed = yield* search(held.claim, project, "HUGE_FRESH_LINE")
              expect(resumed.coverage.state).toBe("current")
              expect(resumed.hits[0]?.path).toBe("big.md")
              yield* Scope.close(held.scope, Exit.void)
            }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
          options,
        )
      }),
  )

  it.effect(
    "serves a complete pass when a foreground search arrives before an idle-paused pass finishes settling",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, { "a.md": "alpha initial\n", "b.md": "bravo initial\n" })
        const fake = yield* fakes(global)
        fake.state.unavailable = "no model"

        let passes = 0
        let firstPath: string | undefined
        let secondPath: string | undefined
        let finalizerReached = false
        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const finalizerGate = yield* Deferred.make<void>()
        const touched = yield* Deferred.make<void>()
        let signalTouch = false
        const touchObserver = observeTouch(() => (signalTouch ? Deferred.succeed(touched, undefined) : Effect.void))

        const options: RepoSearch.Options = {
          source: (input) =>
            RepoSearchSource.local(input).pipe(
              Effect.map((source) => ({
                ...source,
                inventory: Stream.unwrap(
                  Effect.sync(() => {
                    const pass = ++passes
                    if (pass !== 2) return source.inventory
                    return source.inventory.pipe(
                      Stream.ensuring(
                        Effect.gen(function* () {
                          finalizerReached = true
                          yield* Deferred.await(finalizerGate)
                        }),
                      ),
                    )
                  }),
                ),
                read: (relative) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      if (passes !== 2) return source.read(relative)
                      if (firstPath === undefined) firstPath = relative
                      if (relative !== firstPath && secondPath === undefined) {
                        secondPath = relative
                        yield* Deferred.succeed(entered, undefined)
                        yield* Deferred.await(gate)
                      }
                      return source.read(relative)
                    }),
                  ),
              })),
            ),
        }

        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              yield* search(held.claim, project, "initial")
              expect(passes).toBe(1)

              yield* write(project, {
                "a.md": "alpha RACE_FRESH_A content\n",
                "b.md": "bravo RACE_FRESH_B content\n",
              })
              const firstSearch = yield* search(held.claim, project, "RACE_FRESH_A").pipe(Effect.forkChild)
              yield* Deferred.await(entered)
              yield* TestClock.adjust(RepoSearch.RECONCILE_WAIT)
              expect((yield* Fiber.join(firstSearch)).coverage.state).toBe("warming")

              // Clear active so pass 2 pauses, then hold pass 2 inside its inventory finalizer while root.current is live.
              fake.state.active.clear()
              yield* Deferred.succeed(gate, undefined)
              yield* advance(() => finalizerReached)
              expect(secondPath).toBeDefined()
              const expectedPath = secondPath
              if (expectedPath === undefined)
                return yield* Effect.fail(new Error("the second file read was not observed"))
              const secondMarker = `RACE_FRESH_${expectedPath[0]!.toUpperCase()}`
              // Premise: pass 2 paused before indexing secondPath.
              expect(
                inspect(global, (db) =>
                  db.query("SELECT count(*) AS n FROM chunk_fts WHERE body LIKE ?").get(`%${secondMarker}%`),
                ),
              ).toEqual({ n: 0 })

              // Foreground search arrives while pass 2 is still tearing down and active is still empty.
              signalTouch = true
              const waiter = yield* search(held.claim, project, secondMarker).pipe(Effect.forkChild)
              yield* Deferred.await(touched)
              yield* Effect.yieldNow
              yield* Deferred.succeed(finalizerGate, undefined)

              const answer = yield* Fiber.join(waiter)
              // Oracle: waiter runs its own complete non-paused follow-up pass (pass 3) and answers current with fresh content.
              expect(answer.coverage.state).toBe("current")
              expect(answer.hits[0]?.path).toBe(expectedPath)
              expect(passes).toBe(3)
              yield* Scope.close(held.scope, Exit.void)
            }).pipe(
              Effect.ensuring(
                Effect.all([Deferred.succeed(gate, undefined), Deferred.succeed(finalizerGate, undefined)], {
                  discard: true,
                }),
              ),
            ),
          options,
          [touchObserver],
        )
      }),
  )

  it.effect(
    "labels a failed first reconciliation on a never-scanned root stale without a hidden retry, then recovers on the next healthy search",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, FILES)
        const fake = yield* fakes(global)
        fake.state.active.clear()

        let inventorySubscriptions = 0
        let failedBorrows = 0
        const fault = { armReconciles: 1, failNextBorrow: false }
        const faultyIndex = RepoSearchIndex.node.replace(
          RepoSearchIndex.node.mapLayer((base) =>
            Layer.effect(
              RepoSearchIndex.Service,
              Effect.map(RepoSearchIndex.Service, (service) =>
                RepoSearchIndex.Service.of({
                  filename: service.filename,
                  store: Effect.gen(function* () {
                    if (fault.failNextBorrow) {
                      fault.failNextBorrow = false
                      failedBorrows++
                      return yield* new RepoSearchIndex.UnavailableError({
                        reason: "busy",
                        message: "index lease temporarily busy",
                      })
                    }
                    const store = yield* service.store
                    return {
                      ...store,
                      touch: (root) =>
                        store.touch(root).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              if (fault.armReconciles <= 0) return
                              fault.armReconciles--
                              fault.failNextBorrow = true
                            }),
                          ),
                        ),
                    }
                  }),
                }),
              ),
            ).pipe(Layer.provide(base)),
          ),
        )

        yield* withService(
          fake,
          (service) =>
            Effect.gen(function* () {
              const held = yield* claim(service)
              // N1 oracle (single failure): initial reconcile borrow fails before store.reconcile runs
              // (0 inventory subscriptions), real store.search still succeeds with scan=never, and the response
              // is stale with reconcileError and no hidden missing-root retry.
              const failed = yield* search(held.claim, project, "invoices")
              expect(failed.coverage.state).toBe("stale")
              expect(failed.coverage.watch).toBe("watching")
              expect(failed.coverage.reconcileError).toBe("index lease temporarily busy")
              expect(failed.coverage.paused).toBeUndefined()
              expect(failed.coverage.status.scan).toBe("never")
              expect(failed.hits).toEqual([])
              expect(failedBorrows).toBe(1)
              expect(inventorySubscriptions).toBe(0)

              // A second search whose own reconcile borrow fails again is still stale (never warming with reconcileError).
              fault.armReconciles = 1
              const stillFailed = yield* search(held.claim, project, "invoices")
              expect(stillFailed.coverage.state).toBe("stale")
              expect(stillFailed.coverage.reconcileError).toBe("index lease temporarily busy")
              expect(stillFailed.hits).toEqual([])
              expect(failedBorrows).toBe(2)
              expect(inventorySubscriptions).toBe(0)

              // Next healthy search runs one real inventory pass and recovers cleanly.
              const recovered = yield* search(held.claim, project, "invoices")
              expect(recovered.coverage.state).toBe("current")
              expect(recovered.coverage.reconcileError).toBeUndefined()
              expect(recovered.hits.map((hit) => hit.path)).toEqual(["docs/billing.md"])
              expect(inventorySubscriptions).toBe(1)
              yield* Scope.close(held.scope, Exit.void)
            }),
          hooked(
            Effect.sync(() => {
              inventorySubscriptions++
            }),
          ),
          [faultyIndex],
        )
      }),
  )

  it.effect("does not emit reused metadata when a watch-triggered scan is already in flight on a large root", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-svc-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const fake = yield* fakes(global)
      fake.state.unavailable = "no model"

      const passes = { count: 0, slow: false, holdPass: 0 }
      const entered = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const touched = yield* Deferred.make<void>()
      let signalTouch = false
      const touchObserver = observeTouch(() => (signalTouch ? Deferred.succeed(touched, undefined) : Effect.void))

      const before = Effect.suspend(() => {
        passes.count++
        const hold =
          passes.count === passes.holdPass
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate)))
            : Effect.void
        const delay = passes.slow ? TestClock.adjust("200 millis") : Effect.void
        return hold.pipe(Effect.andThen(delay))
      })

      yield* withService(
        fake,
        (service) =>
          Effect.gen(function* () {
            const held = yield* claim(service)
            yield* search(held.claim, project, "invoices")
            passes.slow = true
            const measured = yield* search(held.claim, project, "invoices")
            expect([passes.count, measured.coverage.reused]).toEqual([2, undefined])

            const watch = yield* Queue.take(fake.watches)
            yield* TestClock.adjust("5 seconds")

            // Start a watch-triggered pass (pass 3) and hold it in flight while root.dirty is false.
            passes.holdPass = 3
            yield* write(project, { "docs/billing.md": "# Refunds\n\nRefunds are processed on request.\n" })
            yield* Queue.offer(watch.updates, { path: path.join(project, "docs/billing.md"), type: "update" })
            yield* Deferred.await(entered)

            // Foreground search arrives while pass 3 is in flight; await store.touch so reuse check runs mid-pass.
            signalTouch = true
            const pending = yield* search(held.claim, project, "refunds").pipe(Effect.forkChild)
            yield* Deferred.await(touched)
            yield* Effect.yieldNow
            yield* Deferred.succeed(gate, undefined)

            const fresh = yield* Fiber.join(pending)
            // N2 oracle: must not emit reused metadata, must mark dirty and wait for its own follow-up pass (pass 4).
            expect(fresh.coverage.reused).toBeUndefined()
            expect(fresh.coverage.state).toBe("current")
            expect(fresh.hits[0]?.path).toBe("docs/billing.md")
            expect(passes.count).toBe(4)
            yield* Scope.close(held.scope, Exit.void)
          }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
        hooked(before),
        [touchObserver],
      )
    }),
  )

  // B2 through the real worker: the real RepoSearchEmbedding adapter over a tiny private snapshot, behind a controlled
  // broker that returns 768-dimensional one-hot vectors. No native model or worker. The snapshot's GRAPH DIRECTORY
  // becomes unsearchable during inference, so the adapter's post-inference generation check fails with EACCES.
  itPosix(
    "keeps the real worker alive through an unreadable snapshot during background and query inference, then resumes hybrid",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-svc-")
        const global = yield* temp("repo-search-global-")
        const snapshot = yield* temp("repo-search-model-")
        yield* write(project, FILES)
        yield* write(snapshot, {
          "tokenizer.json": '{"model":"unigram-v1"}',
          "tokenizer_config.json": '{"model_max_length":8192}',
          "onnx/model_int8.onnx": "graph-bytes-v1",
        })
        const graphDirectory = path.join(snapshot, "onnx")
        // Registered after the temp directories, so it runs first and they can be removed however the test ends.
        yield* Effect.acquireRelease(Effect.void, () => Effect.promise(() => fs.chmod(graphDirectory, 0o755)))
        const fake = yield* fakes(global)

        // Literal one-hot vectors by known words; the real store ranks them. Queries arrive with "query: ".
        const slots: ReadonlyArray<readonly [string, number]> = [
          ["verifyCredentials", 0],
          ["Invoices", 1],
          ["JobQueue", 2],
          ["Refunds", 3],
          ["payment", 1],
        ]
        const oneHot = (text: string) => {
          const slot = slots.find(([word]) => text.includes(word))?.[1] ?? 767
          return Array.from({ length: 768 }, (_, at) => (at === slot ? 1 : 0))
        }
        const fault = { document: false, query: false }
        const faulted = yield* Deferred.make<void>()
        const broker = Embeddings.Service.of({
          embed: (input) =>
            Effect.promise(async () => {
              const query = input.priority === "interactive"
              if (query ? fault.query : fault.document) {
                if (query) fault.query = false
                else fault.document = false
                await fs.chmod(graphDirectory, 0o000)
                Deferred.doneUnsafe(faulted, Effect.void)
              }
              return { vectors: input.inputs.map(oneHot), promptTokens: 0 }
            }),
        })
        const arctic = Embeddings.DEFAULT_EMBEDDING_MODEL!
        const model = { ...arctic, backend: { ...arctic.backend, snapshotEnv: undefined, snapshotDir: snapshot } }
        const adapterContext = yield* Layer.build(
          RepoSearchEmbedding.layer(model).pipe(Layer.provide(Layer.succeed(Embeddings.Service, broker))),
        )
        const adapter = Context.get(adapterContext, RepoSearchEmbedding.Service)
        const graphAccess = Effect.promise(() =>
          fs.realpath(path.join(graphDirectory, "model_int8.onnx")).then(
            () => "resolved",
            (error: NodeJS.ErrnoException) => error.code ?? "unknown",
          ),
        )

        yield* withService(
          fake,
          (service, index) =>
            Effect.gen(function* () {
              const held = yield* claim(service)

              // 1. The first background batch loses access to the graph while the broker runs.
              fault.document = true
              const first = yield* search(held.claim, project, "invoices")
              expect(first.hits[0]?.path).toBe("docs/billing.md")
              const fired = yield* TestClock.withLive(Deferred.await(faulted).pipe(Effect.timeoutOption("20 seconds")))
              expect(Option.isSome(fired)).toBe(true)
              // The one admission that preceded the faulted batch.
              yield* take(fake.memoryCalls, 1)
              // Precondition, so the fault cannot be vacuous: the graph no longer resolves.
              expect(yield* graphAccess).toBe("EACCES")

              // Worker survival: a new file is reconciled and answered through the same claim while still unreadable.
              yield* write(project, { "docs/refunds.md": "# Refunds\n\nRefunds are issued within five days.\n" })
              const pending = yield* search(held.claim, project, "refunds").pipe(Effect.forkChild)
              // A live worker answers within real milliseconds. A dead one leaves the search waiting on its five-second
              // bound, which only TestClock time can end, so this never sleeps through that bound in real time.
              const prompt = yield* TestClock.withLive(Fiber.await(pending).pipe(Effect.timeoutOption("20 seconds")))
              if (Option.isNone(prompt)) yield* TestClock.adjust(RepoSearch.RECONCILE_WAIT)
              const survived = yield* Fiber.join(pending)
              expect({
                state: survived.coverage.state,
                first: survived.hits[0]?.path,
                method: survived.method,
                files: survived.coverage.status.files,
              }).toEqual({ state: "current", first: "docs/refunds.md", method: "lexical", files: 4 })
              expect(survived.reason).toStartWith("local embedding model snapshot unreadable")

              // 2. Access restored; the requesting Session starts again and the same worker embeds all four chunks.
              yield* Effect.promise(() => fs.chmod(graphDirectory, 0o755))
              const restored = yield* adapter.resolve
              if (!("embedder" in restored)) return yield* Effect.die(new Error(restored.unavailable))
              yield* Queue.offer(fake.started, SESSION)
              yield* settled(index, project, fake, 4, 1, { space: restored.embedder.space, dimensions: 768 })
              expect(yield* Queue.size(fake.memoryCalls)).toBe(0)
              // Independent oracle: four durable 768-dimension float32 vectors (3,072 bytes each) in the real file.
              expect(
                inspect(global, (db) =>
                  db
                    .query("SELECT count(*) AS n, min(length(value)) AS lo, max(length(value)) AS hi FROM vector")
                    .get(),
                ),
              ).toEqual({ n: 4, lo: 3072, hi: 3072 })
              const hybrid = yield* search(held.claim, project, "payment statements")
              expect({ method: hybrid.method, first: hybrid.hits[0]?.path }).toEqual({
                method: "hybrid",
                first: "docs/billing.md",
              })

              // 3. A query loses access during its own inference: typed lexical fallback, never a defect.
              fault.query = true
              const fallback = yield* search(held.claim, project, "payment invoices")
              expect(fault.query).toBe(false)
              expect({ method: fallback.method, first: fallback.hits[0]?.path }).toEqual({
                method: "lexical",
                first: "docs/billing.md",
              })
              expect(fallback.hits[0]?.text).toContain("Monthly invoices")
              expect(fallback.reason).toStartWith(`query embedding failed: ${RepoSearchEmbedding.SNAPSHOT_CHANGED}`)

              yield* Effect.promise(() => fs.chmod(graphDirectory, 0o755))
              const again = yield* search(held.claim, project, "payment statements")
              expect({ method: again.method, first: again.hits[0]?.path }).toEqual({
                method: "hybrid",
                first: "docs/billing.md",
              })
              yield* Scope.close(held.scope, Exit.void)
            }),
          undefined,
          [RepoSearchEmbedding.node.replace(Layer.succeed(RepoSearchEmbedding.Service, adapter))],
        )
      }),
    // Controlled inference exercises filesystem and SQLite across five searches; failure probes have real watchdogs.
    60_000,
  )
})

const observeTouch = (after: () => Effect.Effect<unknown>) =>
  RepoSearchIndex.node.replace(
    RepoSearchIndex.node.mapLayer((base) =>
      Layer.effect(
        RepoSearchIndex.Service,
        Effect.map(RepoSearchIndex.Service, (service) =>
          RepoSearchIndex.Service.of({
            filename: service.filename,
            store: Effect.map(service.store, (store) => ({
              ...store,
              touch: (root) => store.touch(root).pipe(Effect.tap(after)),
            })),
          }),
        ),
      ).pipe(Layer.provide(base)),
    ),
  )

const rootRow = (global: string, root: string) =>
  inspect(
    global,
    (db) =>
      db.query("SELECT scan, scan_error, scanned_at, unreadable FROM root WHERE path = ?").get(root) as {
        scan: string
        scan_error: string | null
        scanned_at: number | null
        unreadable: number
      } | null,
  )

const fileDocIDs = (global: string) =>
  Object.fromEntries(
    (
      inspect(global, (db) => db.query("SELECT path, document_id FROM file ORDER BY path").all()) as Array<{
        path: string
        document_id: number
      }>
    ).map((row) => [row.path, row.document_id]),
  )

describe("RepoSearchIndex lease", () => {
  it.live("lets one owner use the index file and degrades a second owner explicitly", () =>
    Effect.gen(function* () {
      const global = yield* temp("repo-search-global-")
      const owner = Effect.map(
        Layer.build(
          LayerNode.compile(RepoSearchIndex.node, { replacements: [Global.node.replace(globalLayer(global))] }),
        ),
        (context) => Context.get(context, RepoSearchIndex.Service),
      )
      // Two independently built services stand in for two OpenCode processes sharing one data directory.
      const a = yield* owner
      const b = yield* owner
      const held = yield* Scope.make()
      yield* a.store.pipe(Scope.provide(held))
      const refused = yield* Effect.scoped(b.store).pipe(Effect.flip)
      expect(refused).toMatchObject({ _tag: "RepoSearchIndex.UnavailableError", reason: "busy" })
      expect(leases(global)).toHaveLength(1)
    }),
  )
})
