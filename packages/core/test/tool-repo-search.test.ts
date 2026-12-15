import { describe, expect } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Context, Deferred, Duration, Effect, Layer, Option, Queue, Schema, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { RepoSearch } from "@opencode/core/repo-search"
import { RepoSearchEmbedding } from "@opencode/core/repo-search-embedding"
import { RepoSearchIndex } from "@opencode/core/repo-search-index"
import { RepoSearchStore } from "@opencode/core/repo-search/store"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Tool } from "@opencode/core/tool"
import { RepoSearchTool } from "@opencode/core/tool/plugin/repo-search"
import { Document, type Entry, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { drain } from "./lib/clock"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { agentHost, host } from "./plugin/host"

// Like the other ripgrep-backed suites, these need a real rg; the harness forbids downloading one.
const describeSearch = Bun.which("rg") || existsSync(path.join(Global.Path.bin, "rg")) ? describe : describe.skip

const sessionID = Session.ID.make("ses_repo_search_tool")

// Literal fixture: three files whose answers are known independently of the implementation.
const FILES = {
  "src/auth.ts":
    "export function verifyCredentials(user: string, password: string) {\n  return checkPasswordHash(user, password)\n}\n",
  "docs/billing.md": "# Invoices\n\nMonthly invoices are generated on the first day of each month.\n",
  "src/queue.ts": "export class JobQueue {\n  enqueue(job: Job) {\n    this.jobs.push(job)\n  }\n}\n",
}

// Literal unit vectors per fixture document, and for the one semantic query below. Not search results:
// the store still has to rank them through BM25, cosine and the blend.
const vectorFor = (text: string, purpose: "document" | "query") => {
  if (purpose === "query") return text === "payment statements" ? [0, 0.99, 0.1] : [0.58, 0.58, 0.58]
  if (text.includes("verifyCredentials")) return [1, 0, 0]
  if (text.includes("Invoices")) return [0, 1, 0]
  if (text.includes("JobQueue")) return [0, 0, 1]
  return [0.58, 0.58, 0.58]
}

const document = (experimental?: ConstructorParameters<typeof ConfigExperimental.Info>[0]) =>
  new Document({
    type: "document",
    info: new Info(experimental === undefined ? {} : { experimental: new ConfigExperimental.Info(experimental) }),
  })

interface FakeWatch {
  readonly path: string
  readonly updates: Queue.Queue<Watcher.Update, Cause.Done>
  readonly closed: Deferred.Deferred<void>
}

/** Controlled host dependencies: embedding, Session activity, memory admission and the file watch. */
const fakes = Effect.gen(function* () {
  const embedCalls: Array<{ readonly inputs: ReadonlyArray<string>; readonly purpose: "document" | "query" }> = []
  const memoryCalls = yield* Queue.unbounded<void>()
  const watches = yield* Queue.unbounded<FakeWatch>()
  const watchList: FakeWatch[] = []
  const state = {
    active: new Set<string>([sessionID]),
    memory: undefined as string | undefined,
    embedding: "available" as "available" | "missing",
  }
  const started = yield* Queue.unbounded<string>()
  const embedder: RepoSearchStore.Embedder = {
    space: "test-space/fixture-v1",
    dimensions: 3,
    embed: (inputs, purpose) =>
      Effect.sync(() => {
        embedCalls.push({ inputs: [...inputs], purpose })
        return inputs.map((input) => vectorFor(input, purpose))
      }),
  }
  const embedding = RepoSearchEmbedding.Service.of({
    resolve: Effect.sync(() =>
      state.embedding === "available"
        ? { embedder }
        : { unavailable: "local embedding model snapshot /models/arctic is missing tokenizer.json" },
    ),
  })
  const signals = RepoSearch.Signals.of({
    active: Effect.sync(() => new Set(state.active)),
    started: Stream.fromQueue(started),
    memory: Effect.sync(() => {
      Queue.offerUnsafe(memoryCalls, undefined)
      return state.memory
    }),
  })
  const watcher = Watcher.Service.of({
    subscribe: (input, onReady = Effect.void) =>
      Effect.succeed(
        Stream.unwrap(
          Effect.gen(function* () {
            const updates = yield* Queue.make<Watcher.Update, Cause.Done>()
            const watch: FakeWatch = { path: input.path, updates, closed: yield* Deferred.make<void>() }
            yield* Effect.addFinalizer(() => Deferred.succeed(watch.closed, undefined))
            watchList.push(watch)
            yield* Queue.offer(watches, watch)
            yield* onReady
            return Stream.fromQueue(updates)
          }),
        ),
      ),
  })
  return { embedCalls, memoryCalls, watches, watchList, state, started, embedder, embedding, signals, watcher }
})

type Fakes = Effect.Success<typeof fakes>

type Hook = (event: { system: Array<{ text: string }>; tools: Record<string, unknown> }) => Effect.Effect<void>

const pluginNode = (hooks: Map<string, Hook>) =>
  makeLocationNode({
    name: "test/repo-search-tool-plugin",
    layer: Layer.effectDiscard(
      registerToolPlugin(RepoSearchTool.Plugin, {
        session: {
          hook: (name: string, callback: Hook) =>
            Effect.sync(() => {
              hooks.set(name, callback)
              return { dispose: Effect.void }
            }),
        } as never,
      }),
    ),
    deps: [
      Config.node,
      Environment.node,
      FileAccess.node,
      Flag.node,
      Location.node,
      Permission.node,
      RepoSearch.node,
      Tool.node,
    ],
  })

interface Handles {
  readonly registry: Tool.Interface
  readonly index: RepoSearchIndex.Interface
  readonly config: Config.TestInterface
  readonly bus: Bus.Interface
  readonly agent: Agent.Interface
  readonly hooks: Map<string, Hook>
}

const withTools = <A, E, R>(
  input: {
    readonly directory: string
    readonly global: string
    readonly fakes: Fakes
    readonly entries?: Entry[]
    readonly assertions?: Permission.AssertInput[]
    readonly permission?: Partial<Permission.Interface>
    readonly environment?: Environment.Interface
    readonly replacements?: LayerNode.Replacements
  },
  body: (handles: Handles) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const configContext = yield* Layer.build(Config.testLayer(input.entries ?? []))
    const hooks = new Map<string, Hook>()
    return yield* Effect.gen(function* () {
      return yield* body({
        registry: yield* Tool.Service,
        index: yield* RepoSearchIndex.Service,
        config: Context.get(configContext, Config.Test),
        bus: yield* Bus.Service,
        agent: yield* Agent.Service,
        hooks,
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Tool.node, Bus.node, Agent.node, RepoSearchIndex.node, pluginNode(hooks)]),
          [
            Config.node.replace(Layer.succeedContext(configContext)),
            App.node.replace(App.layer({ channel: "latest" })),
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(input.directory) })),
              ),
            ),
            Permission.node.replace(
              permissionLayer({
                assert: (assertion) =>
                  Effect.sync(() => {
                    input.assertions?.push(assertion)
                  }),
                ...input.permission,
              }),
            ),
            ...(input.environment
              ? [Environment.node.replace(Layer.succeed(Environment.Service, input.environment))]
              : []),
            Global.node.replace(globalLayer(input.global)),
            RepoSearchEmbedding.node.replace(Layer.succeed(RepoSearchEmbedding.Service, input.fakes.embedding)),
            RepoSearch.signalsNode.replace(Layer.succeed(RepoSearch.Signals, input.fakes.signals)),
            Watcher.node.replace(Layer.succeed(Watcher.Service, input.fakes.watcher)),
            ...(input.replacements ?? []),
          ],
        ),
      ),
    )
  })

const globalLayer = (root: string) =>
  Global.layerWith({
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    bin: path.join(root, "cache", "bin"),
    log: path.join(root, "data", "log"),
    repos: path.join(root, "data", "repos"),
  })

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

const call = (input: unknown, id = "call-repo-search") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "repo_search", input },
})

const indexFile = (global: string) => path.join(global, "data", "repo-search", "index.sqlite")

const text = (result: { readonly content?: ReadonlyArray<Tool.Content> }) =>
  result.content?.[0]?.type === "text" ? result.content[0].text : ""

/** Waits until the background drain checked admission `count` more times: each check precedes one batch. */
const admissions = (fakes: Fakes, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Queue.take(fakes.memoryCalls), { discard: true })

/** A real batch admission precedes inference; only durable store status proves its vectors were committed. */
const committed = (index: RepoSearchIndex.Interface, root: string, space: RepoSearchStore.Space) => {
  const check: Effect.Effect<void, Error> = Effect.scoped(
    Effect.flatMap(index.store, (store) => store.status({ environment: "local", path: root }, space)),
  ).pipe(
    Effect.mapError((error) => new Error(error.message)),
    Effect.flatMap((status) => {
      const embeddings = status.embeddings
      if (embeddings?.embedded === 3 && embeddings.pending === 0 && embeddings.failed === 0) return Effect.void
      if (embeddings && embeddings.failed > 0)
        return Effect.fail(new Error(`background embedding recorded ${embeddings.failed} failed chunks`))
      return Effect.sleep("5 millis").pipe(Effect.andThen(check))
    }),
  )
  return check.pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail(new Error("timed out waiting for three durable document embeddings")),
    }),
  )
}

// The output-bound sweep runs in one child (fixture/repo-search-output-child.ts): a clipping loop that never returns
// is synchronous, so in-process it would freeze this runner instead of failing a test.
const OUTPUT_CHILD = path.join(import.meta.dir, "fixture", "repo-search-output-child.ts")
const OUTPUT_PROTOCOL = "__REPO_SEARCH_OUTPUT__"
const SCRUBBED_ENV = new Set(["OPENCODE_DB", "OPENCODE_DATA_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"])
// 3- and 4-byte UTF-8 characters in the searched root's own name, which every header repeats. NFD-stable, so the
// canonical path keeps these exact characters.
const MULTIBYTE_NAME = "検索-Ω-😀😀😀😀"

const ChildLine = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("ready"),
      status: Schema.String,
      content: Schema.String,
      error: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ type: Schema.Literal("start"), limit: Schema.Number }),
    Schema.Struct({
      type: Schema.Literal("done"),
      limit: Schema.Number,
      status: Schema.String,
      content: Schema.String,
      error: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ type: Schema.Literal("end") }),
  ]),
)
const decodeChildLine = Schema.decodeUnknownSync(ChildLine)

/** The child's next JSON line within a deadline; a read still pending at the deadline is kept, never lost. */
const childLines = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const state = {
    buffer: "",
    closed: false,
    pending: undefined as ReturnType<typeof reader.read> | undefined,
  }
  const next: Effect.Effect<typeof ChildLine.Type | undefined> = Effect.suspend(() => {
    const newline = state.buffer.indexOf("\n")
    if (newline >= 0) {
      const line = state.buffer.slice(0, newline)
      state.buffer = state.buffer.slice(newline + 1)
      // The real graph may log to stdout; only the child's explicitly framed lines are protocol messages.
      if (!line.startsWith(OUTPUT_PROTOCOL)) return next
      return Effect.succeed(decodeChildLine(line.slice(OUTPUT_PROTOCOL.length)))
    }
    if (state.closed) return Effect.succeed(undefined)
    const pending = (state.pending ??= reader.read())
    return Effect.promise(() => pending).pipe(
      Effect.flatMap((piece) => {
        state.pending = undefined
        if (piece.done) state.closed = true
        else state.buffer += decoder.decode(piece.value, { stream: true })
        return next
      }),
    )
  })
  return (within: Duration.Input) => next.pipe(Effect.timeoutOption(within), Effect.map(Option.getOrUndefined))
}

describeSearch("repo_search tool", () => {
  it.live("executes from a tool snapshot over three fixture files, then ranks with embeddings", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const harness = yield* fakes
      // Idle until the first answer, so it is deterministically keyword-only; the Session's start resumes embedding.
      harness.state.active.clear()
      const assertions: Permission.AssertInput[] = []
      yield* withTools({ directory: project, global, fakes: harness, assertions }, ({ registry, index }) =>
        Effect.gen(function* () {
          const lexical = yield* executeTool(registry, call({ query: "password hash" }))
          expect(lexical.status).toBe("completed")
          expect(lexical.output.results.map((result: { path: string }) => result.path)).toEqual(["src/auth.ts"])
          expect(lexical.output).toMatchObject({
            root: project,
            method: "lexical",
            reason: "no document embeddings yet",
            coverage: { state: "current", watch: "watching", scan: "complete", files: 3, chunks: 3 },
          })
          expect(text(lexical)).toContain(`${path.join(project, "src/auth.ts")}:1-3`)
          expect(text(lexical)).toContain("verifyCredentials")
          expect(assertions.map((assertion) => assertion.action)).toEqual(["repo_search"])

          // The requesting Session starts: one real batch, then durable commit; empty drains do not ask admission.
          harness.state.active.add(sessionID)
          yield* Queue.offer(harness.started, sessionID)
          yield* admissions(harness, 1)
          yield* committed(index, project, harness.embedder)
          expect(yield* Queue.size(harness.memoryCalls)).toBe(0)
          expect(
            harness.embedCalls.filter((entry) => entry.purpose === "document").flatMap((entry) => entry.inputs),
          ).toHaveLength(3)

          const semantic = yield* executeTool(registry, call({ query: "payment statements", limit: 2 }, "call-2"))
          expect(semantic.status).toBe("completed")
          expect(semantic.output.method).toBe("hybrid")
          // No file matches these words, so BM25 ties every file at zero; a path-ordered tie would put src/auth.ts
          // second. Only the 25% Arctic share of the blend puts src/queue.ts there.
          expect(semantic.output.results.map((result: { path: string }) => result.path)).toEqual([
            "docs/billing.md",
            "src/queue.ts",
          ])
          expect(semantic.output.coverage.embeddings).toEqual({ embedded: 3, pending: 0, failed: 0 })
          expect(
            harness.embedCalls.filter((entry) => entry.purpose === "query").flatMap((entry) => entry.inputs),
          ).toEqual(["payment statements"])
        }),
      )
      expect(existsSync(indexFile(global))).toBe(true)
    }),
  )

  it.live("is offered to Build and Explore, hidden by a deny rule, and a refused call does no index work", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const harness = yield* fakes
      yield* withTools(
        {
          directory: project,
          global,
          fakes: harness,
          permission: {
            assert: (assertion) =>
              assertion.action === "repo_search"
                ? Effect.fail(
                    new Permission.BlockedError({
                      rules: [],
                      permission: "repo_search",
                      resources: assertion.resources,
                      reason: "repository search is blocked here",
                    }),
                  )
                : Effect.void,
          },
        },
        ({ registry, agent }) =>
          Effect.gen(function* () {
            yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agent) }))
            const offered = (rules: Permission.Ruleset) =>
              registry
                .snapshot(PermissionPolicy.fromRules(rules))
                .pipe(Effect.map((tools) => tools.definitions.some((tool) => tool.name === "repo_search")))
            const build = yield* agent.get(Agent.defaultID)
            const explore = yield* agent.get(Agent.ID.make("explore"))
            expect(yield* offered(build?.permissions ?? [])).toBe(true)
            expect(yield* offered(explore?.permissions ?? [])).toBe(true)
            expect(Permission.evaluate("repo_search", "anything", explore?.permissions ?? []).effect).toBe("allow")
            expect(yield* offered([{ action: "repo_search", resource: "*", effect: "deny" }])).toBe(false)

            const refused = yield* executeTool(registry, call({ query: "invoices" }))
            expect(refused.status).toBe("error")
            expect(refused.error?.message).toContain("repository search is blocked here")
          }),
      )
      expect(harness.watchList).toEqual([])
      expect(existsSync(indexFile(global))).toBe(false)
    }),
  )

  for (const [label, entries] of [
    ["configured off", [document({ repo_search: false })]],
    // A later project document setting an unrelated experimental key must not re-enable a global disable.
    [
      "configured off globally under a project experimental block",
      [document({ repo_search: false }), document({ subagent_depth: 2 })],
    ],
  ] as const)
    it.live(`is absent when ${label} and does no index, watch or embedding work`, () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-project-")
        const global = yield* temp("repo-search-global-")
        yield* write(project, FILES)
        const harness = yield* fakes
        yield* withTools({ directory: project, global, fakes: harness, entries: [...entries] }, ({ registry, hooks }) =>
          Effect.gen(function* () {
            const definitions = (yield* registry.snapshot()).definitions.map((tool) => tool.name)
            expect(definitions).not.toContain("repo_search")
            expect((yield* executeTool(registry, call({ query: "invoices" }))).status).toBe("error")
            const event = {
              system: [{ text: "You are Explore." }],
              tools: Object.fromEntries(definitions.map((name) => [name, {}])),
            }
            yield* hooks.get("context")!(event)
            expect(event.system[0]!.text).toBe("You are Explore.")
          }),
        )
        expect(harness.watchList).toEqual([])
        expect(harness.embedCalls).toEqual([])
        expect(existsSync(indexFile(global))).toBe(false)
      }),
    )

  it.effect("refuses from a snapshot captured before a live disable, stops its watch, and returns on re-enable", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const harness = yield* fakes
      yield* withTools({ directory: project, global, fakes: harness }, ({ registry, config, bus }) =>
        Effect.gen(function* () {
          const captured = yield* registry.snapshot()
          const run = (snapshot: Tool.Snapshot, id: string) =>
            snapshot.execute(call({ query: "invoices" }, id)).pipe(
              Effect.map(() => "completed" as const),
              Effect.catchTag("Tool.Error", (error) => Effect.succeed(error.message)),
            )
          expect(yield* run(captured, "call-before")).toBe("completed")
          const watch = yield* Queue.take(harness.watches)

          yield* config.setEntries([document({ repo_search: false })])
          yield* bus.publish(Event.Updated, { sections: ["experimental"] })
          yield* Deferred.await(watch.closed)
          yield* drain
          expect(yield* run(captured, "call-captured")).toContain("repo_search is disabled by configuration")
          expect((yield* registry.snapshot()).definitions.map((tool) => tool.name)).not.toContain("repo_search")
          expect(yield* Queue.size(harness.watches)).toBe(0)

          yield* config.setEntries([])
          yield* bus.publish(Event.Updated, { sections: ["experimental"] })
          yield* drain
          const fresh = yield* registry.snapshot()
          expect(fresh.definitions.map((tool) => tool.name)).toContain("repo_search")
          expect(yield* run(fresh, "call-after")).toBe("completed")
          expect((yield* Queue.take(harness.watches)).path).toBe(project)
        }),
      )
    }),
  )

  it.live("validates input once and bounds output bytes, not only the result count", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(
        project,
        Object.fromEntries(
          Array.from({ length: 12 }, (_, index) => [
            `notes/${index}.md`,
            `ledger entry ${index}\n${"ledger ".repeat(250)}\n`,
          ]),
        ),
      )
      const harness = yield* fakes
      yield* withTools(
        {
          directory: project,
          global,
          fakes: harness,
          entries: [new Document({ type: "document", info: new Info({ tool_output: { max_bytes: 4_000 } }) })],
        },
        ({ registry }) =>
          Effect.gen(function* () {
            for (const input of [
              { query: "" },
              { query: "   " },
              { query: "x".repeat(RepoSearchTool.MAX_QUERY_LENGTH + 1) },
              { query: "ledger", limit: 0 },
              { query: "ledger", limit: RepoSearch.MAX_LIMIT + 1 },
              { query: "ledger", limit: 2.5 },
              { query: "ledger", limit: Number.POSITIVE_INFINITY },
            ]) {
              const result = yield* executeTool(registry, call(input))
              expect(result.status).toBe("error")
              expect(result.error?.message).toContain('Invalid arguments for tool "repo_search"')
            }
            expect(existsSync(indexFile(global))).toBe(false)

            const result = yield* executeTool(registry, call({ query: "ledger", limit: 12 }))
            expect(result.status).toBe("completed")
            expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(4_000)
            expect(result.output.omitted).toBeGreaterThan(0)
            expect(result.output.results.length + result.output.omitted).toBe(12)
            expect(result.metadata).toMatchObject({
              results: result.output.results.length,
              omitted: result.output.omitted,
            })
            for (const shown of result.output.results)
              expect(shown.snippet.length).toBeLessThanOrEqual(RepoSearchTool.SNIPPET_LENGTH)
            expect(text(result)).toContain(`${result.output.omitted} more results omitted`)
          }),
      )
    }),
  )

  it.live("falls back to labeled lexical ranking without a local model snapshot", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const harness = yield* fakes
      harness.state.embedding = "missing"
      yield* withTools({ directory: project, global, fakes: harness }, ({ registry }) =>
        Effect.gen(function* () {
          yield* executeTool(registry, call({ query: "invoices" }))
          const result = yield* executeTool(registry, call({ query: "invoices" }, "call-2"))
          expect(result.output).toMatchObject({
            method: "lexical",
            reason: "local embedding model snapshot /models/arctic is missing tokenizer.json",
            coverage: { paused: "local embedding model snapshot /models/arctic is missing tokenizer.json" },
          })
          expect(result.output.results[0].path).toBe("docs/billing.md")
          expect(text(result)).toContain("Lexical ranking only: local embedding model snapshot")
        }),
      )
      expect(harness.embedCalls).toEqual([])
      expect(yield* Queue.size(harness.memoryCalls)).toBe(0)
    }),
  )

  it.live("refuses a directory with no local execution plane before any index work", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const harness = yield* fakes
      const assertions: Permission.AssertInput[] = []
      // A sandbox plane that can run rg but is not this computer: refused before approval or any host I/O.
      const sandbox = Environment.make(
        Environment.ID.make("sandbox"),
        { spawner: Environment.bare().spawner },
        { rg: Effect.succeed("rg") },
      )
      for (const environment of [Environment.bare(), sandbox]) {
        yield* withTools({ directory: project, global, fakes: harness, environment, assertions }, ({ registry }) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call({ query: "invoices" }))
            expect(result.status).toBe("error")
            expect(result.error?.message).toContain("repo_search only indexes directories on this computer")
          }),
        )
      }
      expect(assertions).toEqual([])
      expect(harness.watchList).toEqual([])
      expect(existsSync(indexFile(global))).toBe(false)
    }),
  )

  it.live("keeps result paths relative to the Location when it is reached through a symlink", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const project = yield* temp("repo-search-project-")
      const links = yield* temp("repo-search-links-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const alias = path.join(links, "alias")
      yield* Effect.promise(() => fs.symlink(project, alias))
      const harness = yield* fakes
      harness.state.active.clear()
      yield* withTools({ directory: alias, global, fakes: harness }, ({ registry }) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ query: "password hash" }))
          expect(result.output.results.map((entry: { path: string }) => entry.path)).toEqual(["src/auth.ts"])
        }),
      )
    }),
  )

  it.live("keeps content within a tiny output limit even with a long scan error", () =>
    Effect.gen(function* () {
      if (process.platform === "win32" || process.getuid?.() === 0) return
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      const deep = Array.from({ length: 12 }, (_, index) => `unreadable-directory-${index}`).join("/")
      yield* write(project, { ...FILES, [`${deep}/notes.md`]: "hidden notes\n" })
      yield* Effect.acquireRelease(
        Effect.promise(() => fs.chmod(path.join(project, deep), 0o000)),
        () => Effect.promise(() => fs.chmod(path.join(project, deep), 0o755)),
      )
      const harness = yield* fakes
      harness.state.active.clear()
      const limit = 160
      yield* withTools(
        {
          directory: project,
          global,
          fakes: harness,
          entries: [new Document({ type: "document", info: new Info({ tool_output: { max_bytes: limit } }) })],
        },
        ({ registry }) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call({ query: "password hash" }))
            expect(result.status).toBe("completed")
            expect(result.output.coverage.state).toBe("partial")
            expect(result.output.coverage.scanError.length).toBeLessThanOrEqual(RepoSearchTool.DETAIL_LENGTH + 3)
            expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(limit)
            expect(result.output.results).toEqual([])
          }),
      )
    }),
  )

  it.live("describes unreadable-only partial coverage without inventing a failed enumeration", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      const harness = yield* fakes
      const result: RepoSearch.Result = {
        root: project,
        method: "lexical",
        hits: [],
        coverage: {
          state: "partial",
          watch: "watching",
          status: { scan: "complete", files: 3, chunks: 3, unreadable: 1 },
        },
      }
      yield* withTools(
        {
          directory: project,
          global,
          fakes: harness,
          replacements: [
            RepoSearch.node.replace(
              Layer.succeed(RepoSearch.Service, {
                claim: Effect.succeed({ search: () => Effect.succeed(result) }),
              }),
            ),
          ],
        },
        ({ registry }) =>
          Effect.gen(function* () {
            const answer = yield* executeTool(registry, call({ query: "invoices" }))
            expect(answer.status).toBe("completed")
            expect(answer.output.coverage).toMatchObject({ state: "partial", scan: "complete", unreadable: 1 })
            expect(text(answer)).toContain("Index partial")
            expect(text(answer)).toContain("1 files could not be read")
            expect(text(answer)).not.toContain("last scan was partial")
            expect(text(answer)).not.toContain("unknown error")
          }),
      )
    }),
  )

  it.live("adds its guidance to every final prompt only when the tool is offered", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      const harness = yield* fakes
      yield* withTools({ directory: project, global, fakes: harness }, ({ registry, hooks }) =>
        Effect.gen(function* () {
          const tools = Object.fromEntries((yield* registry.snapshot()).definitions.map((tool) => [tool.name, {}]))
          for (const name of ["context", "compaction", "generate"]) {
            // A custom agent prompt (such as Explore's) and a family prompt without the guidance placeholder.
            const event = { system: [{ text: "You are a file search specialist." }], tools }
            yield* hooks.get(name)!(event)
            yield* hooks.get(name)!(event)
            expect(event.system[0]!.text).toBe(
              `You are a file search specialist.\n\n${SessionSystemPrompt.REPO_SEARCH_GUIDANCE}`,
            )
          }
          // The default prompt renders it in its tool guidance list, and the hook does not repeat it.
          const rendered = SessionSystemPrompt.make(Object.keys(tools))
          expect(rendered.split(SessionSystemPrompt.REPO_SEARCH_GUIDANCE)).toHaveLength(2)
          const event = { system: [{ text: rendered }], tools }
          yield* hooks.get("context")!(event)
          expect(event.system[0]!.text).toBe(rendered)
          expect(SessionSystemPrompt.make(["read", "grep"])).not.toContain("repo_search")
        }),
      )
      expect(harness.watchList).toEqual([])
    }),
  )

  it.live(
    "scopes external_directory approval to the requested path, not its parent, for invalid external targets",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-project-")
        const outside = yield* temp("repo-search-outside-")
        const global = yield* temp("repo-search-global-")
        yield* write(outside, { ...FILES, "note.md": "standalone file outside the project\n" })
        const harness = yield* fakes
        harness.state.active.clear()
        const assertions: Permission.AssertInput[] = []
        const missingPath = path.join(outside, "missing")
        const filePath = path.join(outside, "note.md")
        const globFor = (dir: string) => path.join(dir, "*").replaceAll("\\", "/")

        yield* withTools({ directory: project, global, fakes: harness, assertions }, ({ registry }) =>
          Effect.gen(function* () {
            const missing = yield* executeTool(registry, call({ query: "invoices", path: missingPath }, "call-missing"))
            expect(missing.status).toBe("error")
            expect(missing.error?.message).toContain("Search path does not exist")

            const file = yield* executeTool(registry, call({ query: "standalone", path: filePath }, "call-file"))
            expect(file.status).toBe("error")
            expect(file.error?.message).toContain("repo_search path must be a directory")
            expect(harness.watchList).toEqual([])
            expect(existsSync(indexFile(global))).toBe(false)

            // Oracle: each external check must name its own target boundary, never widen to the parent directory.
            expect(assertions.map((entry) => [entry.action, entry.resources])).toEqual([
              ["external_directory", [globFor(missingPath)]],
              ["repo_search", ["invoices"]],
              ["external_directory", [globFor(filePath)]],
              ["repo_search", ["standalone"]],
            ])

            const valid = yield* executeTool(registry, call({ query: "invoices", path: outside }, "call-valid"))
            expect(valid.status).toBe("completed")
            expect(valid.output.results[0]?.path).toBe(path.relative(project, path.join(outside, "docs/billing.md")))
            expect(assertions.slice(4).map((entry) => [entry.action, entry.resources])).toEqual([
              ["external_directory", [globFor(outside)]],
              ["repo_search", ["invoices"]],
            ])
          }),
        )
      }),
  )

  it.live("refuses an external_directory denial before repo_search permission or any index work", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const outside = yield* temp("repo-search-outside-")
      const global = yield* temp("repo-search-global-")
      yield* write(outside, FILES)
      const harness = yield* fakes
      const assertions: Permission.AssertInput[] = []
      yield* withTools(
        {
          directory: project,
          global,
          fakes: harness,
          permission: {
            assert: (assertion) =>
              Effect.sync(() => {
                assertions.push(assertion)
              }).pipe(
                Effect.andThen(
                  assertion.action === "external_directory"
                    ? Effect.fail(
                        new Permission.BlockedError({
                          rules: [],
                          permission: "external_directory",
                          resources: assertion.resources,
                          reason: "external directory search denied",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          },
        },
        ({ registry }) =>
          Effect.gen(function* () {
            const refused = yield* executeTool(registry, call({ query: "invoices", path: outside }))
            expect(refused.status).toBe("error")
            expect(refused.error?.message).toContain("external directory search denied")
          }),
      )
      expect(assertions.map((entry) => entry.action)).toEqual(["external_directory"])
      expect(harness.watchList).toEqual([])
      expect(existsSync(indexFile(global))).toBe(false)
    }),
  )

  it.live("renders a failed reconciliation as stale with its reason instead of current or paused, then recovers", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-project-")
      const global = yield* temp("repo-search-global-")
      yield* write(project, FILES)
      const harness = yield* fakes
      harness.state.active.clear()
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
                      message: "another process locked the index",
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

      yield* withTools({ directory: project, global, fakes: harness, replacements: [faultyIndex] }, ({ registry }) =>
        Effect.gen(function* () {
          const initial = yield* executeTool(registry, call({ query: "invoices" }, "call-1"))
          expect(initial.status).toBe("completed")
          expect(initial.output.coverage.state).toBe("current")

          yield* write(project, { "docs/refunds.md": "# Refunds\n\nRefunds are processed within five days.\n" })
          fault.armReconcile = true
          const failed = yield* executeTool(registry, call({ query: "invoices" }, "call-2"))
          expect(failed.status).toBe("completed")
          expect(failed.output.coverage.state).toBe("stale")
          expect(failed.output.coverage.watch).toBe("watching")
          expect(failed.output.coverage.reconcileError).toBe("another process locked the index")
          expect(failed.output.coverage.paused).toBeUndefined()
          expect(text(failed)).toContain("The last reconciliation failed (another process locked the index)")
          expect(text(failed)).not.toContain("No live file watch")
          expect(text(failed)).not.toContain("Background embedding paused")

          const recovered = yield* executeTool(registry, call({ query: "refunds" }, "call-3"))
          expect(recovered.status).toBe("completed")
          expect(recovered.output.coverage.state).toBe("current")
          expect(recovered.output.coverage.reconcileError).toBeUndefined()
          expect(recovered.output.results[0]?.path).toBe("docs/refunds.md")
        }),
      )
    }),
  )

  it.live(
    "keeps every content within any tool_output.max_bytes, small or cutting multibyte text, in one bounded child",
    () =>
      Effect.gen(function* () {
        const parent = yield* temp("repo-search-output-")
        const global = yield* temp("repo-search-global-")
        const project = path.join(parent, MULTIBYTE_NAME)
        const errorFile = path.join(parent, "output-child.stderr")
        yield* write(project, {
          ...FILES,
          "docs/請求書.md": `# 請求書 invoices\n\n${"😀 Ω 請求書 invoices ".repeat(40)}\n`,
        })
        const root = yield* Effect.promise(() => fs.realpath(project))
        expect(root.endsWith(MULTIBYTE_NAME)).toBe(true)
        // White-box input selection only: these budgets put the header's cut on every byte of the multibyte name,
        // allowing for a short label before the root. The oracle below does not depend on the rendering.
        const offset = Buffer.byteLength(root.slice(0, root.length - MULTIBYTE_NAME.length))
        const window = Array.from({ length: Buffer.byteLength(MULTIBYTE_NAME) + 16 }, (_, k) => 64 + offset + k)
        const budgets = [1, 10, 63, 64, 65, 160, ...window, 1_000, 4_000]

        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn([process.execPath, "run", OUTPUT_CHILD, project, global, JSON.stringify(budgets)], {
              cwd: path.join(import.meta.dir, ".."),
              // The child scrubs these again before importing anything; it also refuses to run without a test home.
              env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !SCRUBBED_ENV.has(name))),
              stdin: "ignore",
              stdout: "pipe",
              // Keep diagnostics draining even while the parent waits for a protocol line.
              stderr: Bun.file(errorFile),
              // This native child deadline remains effective if the test runner abandons its Effect on timeout.
              timeout: 75_000,
              killSignal: "SIGKILL",
            }),
          ),
          (child) =>
            Effect.promise(async () => {
              if (child.exitCode === null) child.kill("SIGKILL")
              await child.exited
            }),
        )
        const next = childLines(child.stdout)
        const stderr = Effect.promise(async () => {
          if (child.exitCode === null) child.kill("SIGKILL")
          await child.exited
          return Bun.file(errorFile).text()
        })

        // Readiness handshake: the harness booted and answered once, so a later silence is not a cold-boot failure.
        const ready = yield* next("60 seconds")
        if (ready?.type !== "ready")
          return yield* Effect.die(
            new Error(
              `output child never became ready (boot or import failure, not a clipping hang):\n${yield* stderr}`,
            ),
          )
        expect({ status: ready.status, error: ready.error }).toEqual({ status: "completed", error: undefined })
        // Preconditions: the header names the multibyte root, and the full answer is larger than every window budget.
        expect(ready.content.split("\n")[0]).toContain(MULTIBYTE_NAME)
        expect(Buffer.byteLength(ready.content)).toBeGreaterThan(window.at(-1)!)

        const results: Array<{ limit: number; status: string; content: string; error?: string }> = []
        for (const limit of budgets) {
          const started = yield* next("10 seconds")
          const done = started?.type === "start" && started.limit === limit ? yield* next("10 seconds") : undefined
          if (done?.type !== "done" || done.limit !== limit)
            return yield* Effect.die(
              new Error(
                `max_bytes=${limit} did not return within 10 seconds although the child was ready; a synchronous loop in output clipping looks like this:\n${yield* stderr}`,
              ),
            )
          results.push(done)
        }
        expect((yield* next("10 seconds"))?.type).toBe("end")

        // Oracle, independent of the rendering: every answer completes and fits its budget in UTF-8 bytes, and no
        // character is torn (a split surrogate pair does not survive a UTF-8 round trip).
        expect(
          results
            .filter(
              (result) =>
                result.status !== "completed" ||
                Buffer.byteLength(result.content) > result.limit ||
                Buffer.from(result.content, "utf8").toString("utf8") !== result.content,
            )
            .map((result) => ({
              limit: result.limit,
              status: result.status,
              error: result.error,
              bytes: Buffer.byteLength(result.content),
            })),
        ).toEqual([])
        // Non-vacuity: at least one window budget really cut inside the multibyte name.
        expect(
          results.some(
            (result) =>
              window.includes(result.limit) &&
              result.content.includes(MULTIBYTE_NAME.slice(0, 1)) &&
              !result.content.includes(MULTIBYTE_NAME),
          ),
        ).toBe(true)
      }),
    // One child boots the harness and runs about 50 searches; its own 75s SIGKILL cap is below this runner deadline.
    90_000,
  )
})
