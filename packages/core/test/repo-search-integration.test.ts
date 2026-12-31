import { describe, expect } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Embeddings } from "@opencode/core/embeddings"
import { createNativeProcessEmbedder } from "@opencode/core/embeddings-process"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Provider } from "@opencode/core/provider"
import { RepoSearch } from "@opencode/core/repo-search"
import { RepoSearchEmbedding } from "@opencode/core/repo-search-embedding"
import { RepoSearchIndex } from "@opencode/core/repo-search-index"
import { RepoSearchStore } from "@opencode/core/repo-search/store"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Tool } from "@opencode/core/tool"
import { modelTools } from "@opencode/core/tool/model-policy"
import { RepoSearchTool } from "@opencode/core/tool/plugin/repo-search"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Document, type Entry, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Model } from "@opencode/schema/model"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Cause, Deferred, Duration, Effect, Layer, Queue, Schema, Stream } from "effect"
import PROMPT_GPT from "../src/plugin/system-prompt/gpt.txt"
import PROMPT_DEEPSEEK from "../src/plugin/system-prompt/deepseek.txt"
import { withEnv } from "./fixture/env"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { offlineModels } from "./fixture/models"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const hasRipgrep = Boolean(Bun.which("rg") || existsSync(path.join(Global.Path.bin, "rg")))
const describeSearch = hasRipgrep ? describe : describe.skip

// Explicit opt-in gate for the local Arctic snapshot proof; ambient LOCAL_EMBED_SNAPSHOT never opts in.
const NATIVE_SNAPSHOT_ENV = "OPENCODE_TEST_REPO_SEARCH_SNAPSHOT"
const nativeSnapshot = process.env[NATIVE_SNAPSHOT_ENV]?.trim() || undefined
const describeNative = hasRipgrep && nativeSnapshot ? describe : describe.skip

// Three real fixture files with independent known-answer spans and disjoint vocabulary for semantic queries.
const FILES = {
  "src/auth.ts":
    "export function verifyCredentials(user: string, password: string) {\n  return checkPasswordHash(user, password)\n}\n",
  "docs/billing.md": "# Invoices\n\nMonthly invoices are generated on the first day of each month.\n",
  "src/queue.ts": "export class JobQueue {\n  enqueue(job: Job) {\n    this.jobs.push(job)\n  }\n}\n",
}

const CUSTOM_AGENT_ID = Agent.ID.make("specialist")
const CUSTOM_AGENT_PROMPT = "You are a custom codebase specialist."

// Fixed unit vectors per fixture file and query; the real SQLite store still computes BM25, cosine and the 75/25 blend.
const vectorFor = (text: string, purpose: "document" | "query") => {
  if (purpose === "query") {
    if (text === "payment statements") return [0, 0.99, 0.1]
    if (text === "checkPasswordHash") return [0, 1, 0]
    return [0.58, 0.58, 0.58]
  }
  if (text.includes("verifyCredentials")) return [1, 0, 0]
  if (text.includes("Invoices")) return [0, 1, 0]
  if (text.includes("JobQueue")) return [0, 0, 1]
  return [0.58, 0.58, 0.58]
}

const document = (experimental: ConstructorParameters<typeof ConfigExperimental.Info>[0]) =>
  new Document({
    type: "document",
    info: new Info({ experimental: new ConfigExperimental.Info(experimental) }),
  })

const unexpectedNpm = (pkg: string) =>
  Effect.fail(new Npm.InstallFailedError({ add: [pkg], dir: "", cause: new Error(`Unexpected Npm call: ${pkg}`) }))

interface RecordedWatch {
  readonly path: string
  readonly type: Parameters<Watcher.Interface["subscribe"]>[0]["type"]
  readonly closed: Deferred.Deferred<void>
}

/** Controlled external host dependencies: embedding vectors, Session activity, memory admission and file watches. */
const makeFakes = Effect.gen(function* () {
  const resolveCalls = { count: 0 }
  const embedCalls: Array<{ readonly inputs: ReadonlyArray<string>; readonly purpose: "document" | "query" }> = []
  const memoryCalls = yield* Queue.unbounded<void>()
  const documentsEmbedded = yield* Deferred.make<void>()
  const watchList: RecordedWatch[] = []
  const active = new Set<string>()
  const started = yield* Queue.unbounded<string>()
  const counts = { documents: 0 }

  const embedder: RepoSearchStore.Embedder = {
    space: "test-space/instance-acceptance-v1",
    dimensions: 3,
    embed: (inputs, purpose) =>
      Effect.sync(() => {
        embedCalls.push({ inputs: [...inputs], purpose })
        const vectors = inputs.map((input) => vectorFor(input, purpose))
        if (purpose === "document") {
          counts.documents += inputs.length
          if (counts.documents >= Object.keys(FILES).length) Deferred.doneUnsafe(documentsEmbedded, Effect.void)
        }
        return vectors
      }),
  }

  const embedding = RepoSearchEmbedding.Service.of({
    resolve: Effect.sync(() => {
      resolveCalls.count++
      return { embedder }
    }),
  })

  const signals = RepoSearch.Signals.of({
    active: Effect.sync(() => new Set(active)),
    started: Stream.fromQueue(started),
    memory: Effect.sync(() => {
      Queue.offerUnsafe(memoryCalls, undefined)
      return undefined
    }),
  })

  const watcher = Watcher.Service.of({
    subscribe: (input, onReady = Effect.void) =>
      Effect.succeed(
        Stream.unwrap(
          Effect.gen(function* () {
            const updates = yield* Queue.make<Watcher.Update, Cause.Done>()
            const watch: RecordedWatch = { path: input.path, type: input.type, closed: yield* Deferred.make<void>() }
            yield* Effect.addFinalizer(() => Deferred.succeed(watch.closed, undefined))
            watchList.push(watch)
            yield* onReady
            return Stream.fromQueue(updates)
          }),
        ),
      ),
  })

  return {
    resolveCalls,
    embedCalls,
    memoryCalls,
    documentsEmbedded,
    watchList,
    active,
    started,
    embedder,
    embedding,
    signals,
    watcher,
  }
})

type Fakes = Effect.Success<typeof makeFakes>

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

const writeFiles = (root: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([file, content]) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await fs.writeFile(path.join(root, file), content)
      }),
    ),
  )

const indexFile = (globalRoot: string) => path.join(globalRoot, "data", "repo-search", "index.sqlite")

const textContent = (result: Tool.NormalizedResult) =>
  result.content[0]?.type === "text" ? result.content[0].text : ""

const decodeOutput = Schema.decodeUnknownSync(RepoSearchTool.Output)

/**
 * Waits for the document embedding call(s) to finish, then confirms durable SQLite commit through the real
 * index store's status (independent of whether empty batches invoke the memory admission callback).
 */
const waitForEmbedded = (input: {
  readonly index: RepoSearchIndex.Interface
  readonly root: string
  readonly space: RepoSearchStore.Space
  readonly expected: number
  readonly ready: Deferred.Deferred<void>
  readonly failed?: Deferred.Deferred<never, Error>
}) =>
  Effect.gen(function* () {
    yield* input.failed
      ? Effect.raceFirst(Deferred.await(input.ready), Deferred.await(input.failed))
      : Deferred.await(input.ready)
    const rootRef: RepoSearchStore.RootRef = { environment: "local", path: input.root }
    const check: Effect.Effect<void, Error> = Effect.scoped(
      Effect.gen(function* () {
        const store = yield* input.index.store
        return yield* store.status(rootRef, input.space)
      }),
    ).pipe(
      Effect.mapError((error) => new Error(error.message)),
      Effect.flatMap((status) => {
        const embeddings = status.embeddings
        if (embeddings && embeddings.embedded >= input.expected && embeddings.pending === 0 && embeddings.failed === 0)
          return Effect.void
        if (embeddings && embeddings.failed > 0)
          return Effect.fail(new Error(`background embedding recorded ${embeddings.failed} failed chunks`))
        return Effect.sleep("5 millis").pipe(Effect.andThen(check))
      }),
    )
    yield* check.pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(new Error(`timed out waiting for ${input.expected} durable embeddings`)),
      }),
    )
  })

const guidanceCount = (parts: ReadonlyArray<{ readonly text: string }>) =>
  parts.reduce((total, part) => total + part.text.split(SessionSystemPrompt.REPO_SEARCH_GUIDANCE).length - 1, 0)

const toolMap = (snapshot: Tool.Snapshot): SessionHooks["context"]["tools"] =>
  Object.fromEntries(
    snapshot.definitions.map((definition) => [
      definition.name,
      { description: definition.description, input: definition.inputSchema },
    ]),
  )

interface Handles {
  readonly sessions: Session.Interface
  readonly tools: Tool.Interface
  readonly agents: Agent.Interface
  readonly hooks: PluginHooks.Interface
  readonly flags: Flag.Interface
  readonly embedding: RepoSearchEmbedding.Interface
  readonly index: RepoSearchIndex.Interface
  readonly ref: Location.Ref
}

/**
 * Boots the real `Instance.layer` -> `PluginSupervisor` -> `PluginInternal` -> `Tool.Service` graph with
 * `discovery: false`, offline model catalog, disabled config plugin source and rejected Npm installs.
 */
const withInstance = <A, E, R>(
  input: {
    readonly directory: string
    readonly global: string
    readonly channel: App.Info["channel"]
    readonly entries?: Entry[]
    readonly embedding: Layer.Layer<RepoSearchEmbedding.Service>
    readonly fakes: Fakes
  },
  body: (handles: Handles) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const shared: LayerNode.Replacements = [
        App.node.replace(App.configured({ channel: input.channel })),
        Global.node.replace(globalLayer(input.global)),
        offlineModels,
        SessionExecution.node.replace(SessionExecution.noopLayer),
        RepoSearchEmbedding.node.replace(input.embedding),
        RepoSearch.signalsNode.replace(Layer.succeed(RepoSearch.Signals, input.fakes.signals)),
        Watcher.node.replace(Layer.succeed(Watcher.Service, input.fakes.watcher)),
      ]

      const instancesNode = makeGlobalNode({
        service: LocationServiceMap.Service,
        deps: [Database.node, Bus.node, RepoSearchEmbedding.node, RepoSearchIndex.node],
        layer: Layer.effect(
          LocationServiceMap.Service,
          Effect.gen(function* () {
            const database = yield* Database.Service
            const bus = yield* Bus.Service
            const embedding = yield* RepoSearchEmbedding.Service
            const index = yield* RepoSearchIndex.Service
            const map = yield* makeLocationServiceMap(
              (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
              { idleTimeToLive: Duration.infinity },
            )
            const bindings: LayerNode.Replacements = [
              ...shared,
              ...(input.entries === undefined ? [] : [Config.node.replace(Config.testLayer(input.entries))]),
              Database.node.replace(Layer.succeed(Database.Service, database)),
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              RepoSearchEmbedding.node.replace(Layer.succeed(RepoSearchEmbedding.Service, embedding)),
              RepoSearchIndex.node.replace(Layer.succeed(RepoSearchIndex.Service, index)),
              ConfigPluginSource.node.replace(
                Layer.succeed(
                  ConfigPluginSource.Service,
                  ConfigPluginSource.Service.of({
                    operations: () => Effect.succeed([]),
                    changes: () => Stream.never,
                  }),
                ),
              ),
              Npm.node.replace(
                Layer.succeed(
                  Npm.Service,
                  Npm.Service.of({
                    add: unexpectedNpm,
                    resolve: (name) => Effect.succeed({ directory: "", name }),
                    check: () => Effect.succeed(false),
                    update: unexpectedNpm,
                    follows: () => Effect.succeed(false),
                    reject: () => Effect.succeed(false),
                    which: () => Effect.undefined,
                  }),
                ),
              ),
              LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
              Instance.node.replace(
                Layer.succeed(Instance.Service, {
                  provide: (session) => Effect.provide(map.get(session.location)),
                  live: (session) => map.has(session.location),
                }),
              ),
            ]
            return map
          }),
        ),
      })

      const hostLayer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          Bus.node,
          RepoSearchEmbedding.node,
          RepoSearchIndex.node,
          SessionProjector.node,
          Session.node,
          SdkPlugins.node,
          LocationServiceMap.node,
        ]),
        [...shared, LocationServiceMap.node.replace(instancesNode)],
      )

      return yield* Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const sessions = yield* Session.Service
        const embedding = yield* RepoSearchEmbedding.Service
        const index = yield* RepoSearchIndex.Service
        const ref = Location.Ref.make({ directory: AbsolutePath.make(input.directory) })
        return yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          return yield* body({
            sessions,
            tools: yield* Tool.Service,
            agents: yield* Agent.Service,
            hooks: yield* PluginHooks.Service,
            flags: yield* Flag.Service,
            embedding,
            index,
            ref,
          })
        }).pipe(Effect.scoped, Effect.provide(locations.get(ref)))
      }).pipe(Effect.provide(hostLayer), Effect.provideService(Flag.Overrides, undefined))
    }),
  )

const executeSearch = (
  snapshot: Tool.Snapshot,
  input: {
    readonly sessionID: Session.ID
    readonly agent: Agent.ID
    readonly query: string
    readonly limit?: number
    readonly id: string
  },
) =>
  snapshot.execute({
    sessionID: input.sessionID,
    agent: input.agent,
    messageID: SessionMessage.ID.make("msg_repo_search_acceptance"),
    call: {
      type: "tool-call",
      id: input.id,
      name: RepoSearchTool.name,
      input: input.limit === undefined ? { query: input.query } : { query: input.query, limit: input.limit },
    },
  })

describeSearch("repo_search full Instance acceptance", () => {
  // Oracle: release Build and dev Explore snapshots built through PluginInternal both expose direct `repo_search`
  // (including under full_codemode), execute literal exact queries over the 3 real files, and rank fixed unit
  // vectors under the exact 75% BM25 / 25% semantic min-max blend:
  // - "payment statements" ([0, 0.99, 0.1], BM25 = 0): docs/billing.md = 0.25, src/queue.ts = 0.25 * (0.1 / 0.99).
  // - "checkPasswordHash" ([0, 1, 0], lexical in src/auth.ts): src/auth.ts = 0.75, docs/billing.md = 0.25, src/queue.ts = 0.
  it.live("offers direct repo_search on release Build and dev Explore snapshots and ranks 75/25 hybrid", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-int-project-")
      const realProject = yield* Effect.promise(() => fs.realpath(project))
      const releaseGlobal = yield* temp("repo-search-int-release-global-")
      const devGlobal = yield* temp("repo-search-int-dev-global-")
      yield* writeFiles(project, FILES)

      const releaseFakes = yield* makeFakes
      yield* withInstance(
        {
          directory: project,
          global: releaseGlobal,
          channel: "latest",
          embedding: Layer.succeed(RepoSearchEmbedding.Service, releaseFakes.embedding),
          fakes: releaseFakes,
        },
        ({ sessions, tools, agents, flags, index, ref }) =>
          Effect.gen(function* () {
            expect(flags.current().repo_search.enabled).toBe(true)
            const build = yield* agents.get(Agent.defaultID)
            expect(build).toBeDefined()
            const policy = PermissionPolicy.fromRules(build!.permissions)
            const snapshot = yield* tools.snapshot(policy)
            expect(snapshot.definitions.map((definition) => definition.name)).toContain(RepoSearchTool.name)

            const fullCodeModeSnapshot = yield* tools.snapshot(policy, {
              tools: modelTools({ websearch: true, fullCodeMode: true }),
            })
            const fullCodeModeNames = fullCodeModeSnapshot.definitions.map((definition) => definition.name)
            expect(fullCodeModeNames).toContain(RepoSearchTool.name)
            expect(fullCodeModeNames).not.toContain("grep")
            expect(fullCodeModeNames).not.toContain("glob")

            const session = yield* sessions.create({ location: ref, agent: Agent.defaultID })
            // Session is idle for the first call so the response is deterministically lexical.
            const lexical = yield* executeSearch(snapshot, {
              sessionID: session.id,
              agent: Agent.defaultID,
              query: "password hash",
              id: "call-release-lexical",
            })
            const lexicalOutput = decodeOutput(lexical.output)
            expect(lexicalOutput.root).toBe(realProject)
            expect(lexicalOutput.method).toBe("lexical")
            expect(lexicalOutput.reason).toBe("no document embeddings yet")
            expect(lexicalOutput.coverage).toMatchObject({
              state: "current",
              watch: "watching",
              scan: "complete",
              files: 3,
              chunks: 3,
              unreadable: 0,
            })
            expect(lexicalOutput.results.map((hit) => hit.path)).toEqual(["src/auth.ts"])
            expect(lexicalOutput.results[0]).toMatchObject({ path: "src/auth.ts", startLine: 1, endLine: 3 })
            expect(lexicalOutput.results[0]!.snippet).toContain("verifyCredentials")
            expect(lexicalOutput.results[0]!.snippet).toContain("checkPasswordHash")
            expect(textContent(lexical)).toContain(`${path.join(project, "src/auth.ts")}:1-3`)

            // Activate the requesting session and wait for actual durable SQLite embeddings (not an empty-batch check).
            releaseFakes.active.add(session.id)
            yield* Queue.offer(releaseFakes.started, session.id)
            yield* waitForEmbedded({
              index,
              root: realProject,
              space: releaseFakes.embedder,
              expected: Object.keys(FILES).length,
              ready: releaseFakes.documentsEmbedded,
            })
            expect(
              releaseFakes.embedCalls.filter((entry) => entry.purpose === "document").flatMap((entry) => entry.inputs),
            ).toHaveLength(3)

            // Semantic-only query (zero BM25 hits): 25% vector channel lifts docs/billing.md and src/queue.ts over path tie.
            const semantic = yield* executeSearch(snapshot, {
              sessionID: session.id,
              agent: Agent.defaultID,
              query: "payment statements",
              limit: 2,
              id: "call-release-semantic",
            })
            const semanticOutput = decodeOutput(semantic.output)
            expect(semanticOutput.method).toBe("hybrid")
            expect(semanticOutput.coverage.embeddings).toEqual({ embedded: 3, pending: 0, failed: 0 })
            expect(semanticOutput.results.map((hit) => hit.path)).toEqual(["docs/billing.md", "src/queue.ts"])
            expect(semanticOutput.results[0]!.score).toBeCloseTo(0.25, 5)
            expect(semanticOutput.results[1]!.score).toBeCloseTo(0.25 * (0.1 / 0.99), 4)
            expect(semanticOutput.results[0]!.snippet).toContain("Monthly invoices")

            // Competing lexical vs semantic query: exact 75/25 blend ranks src/auth.ts (0.75) ahead of docs/billing.md (0.25).
            const blended = yield* executeSearch(snapshot, {
              sessionID: session.id,
              agent: Agent.defaultID,
              query: "checkPasswordHash",
              limit: 3,
              id: "call-release-blend",
            })
            const blendedOutput = decodeOutput(blended.output)
            expect(blendedOutput.method).toBe("hybrid")
            expect(blendedOutput.results.map((hit) => hit.path)).toEqual([
              "src/auth.ts",
              "docs/billing.md",
              "src/queue.ts",
            ])
            expect(blendedOutput.results[0]!.score).toBeCloseTo(0.75, 5)
            expect(blendedOutput.results[1]!.score).toBeCloseTo(0.25, 5)
            expect(blendedOutput.results[2]!.score).toBeCloseTo(0, 5)
          }),
      )
      expect(existsSync(indexFile(releaseGlobal))).toBe(true)

      const devFakes = yield* makeFakes
      yield* withInstance(
        {
          directory: project,
          global: devGlobal,
          channel: "dev",
          embedding: Layer.succeed(RepoSearchEmbedding.Service, devFakes.embedding),
          fakes: devFakes,
        },
        ({ sessions, tools, agents, flags, ref }) =>
          Effect.gen(function* () {
            expect(flags.current().repo_search.enabled).toBe(true)
            expect(flags.current().full_codemode.enabled).toBe(true)

            const build = yield* agents.get(Agent.defaultID)
            const explore = yield* agents.get(Agent.ID.make("explore"))
            expect(build).toBeDefined()
            expect(explore).toBeDefined()

            // On dev channel, full_codemode moves shell into Code Mode while repo_search remains direct.
            const buildDirect = (yield* tools.snapshot(PermissionPolicy.fromRules(build!.permissions))).definitions.map(
              (definition) => definition.name,
            )
            expect(buildDirect).toContain(RepoSearchTool.name)
            expect(buildDirect).not.toContain("shell")

            const explorePolicy = PermissionPolicy.fromRules(explore!.permissions)
            const exploreSnapshot = yield* tools.snapshot(explorePolicy, {
              tools: modelTools({ websearch: true, fullCodeMode: true }),
            })
            const exploreDirect = exploreSnapshot.definitions.map((definition) => definition.name)
            expect(exploreDirect).toContain(RepoSearchTool.name)
            expect(exploreDirect).not.toContain("grep")
            expect(exploreDirect).not.toContain("glob")

            const exploreSession = yield* sessions.create({ location: ref, agent: Agent.ID.make("explore") })
            const exploreResult = yield* executeSearch(exploreSnapshot, {
              sessionID: exploreSession.id,
              agent: Agent.ID.make("explore"),
              query: "Monthly invoices",
              id: "call-dev-explore",
            })
            const exploreOutput = decodeOutput(exploreResult.output)
            expect(exploreOutput.root).toBe(realProject)
            expect(exploreOutput.coverage).toMatchObject({
              state: "current",
              watch: "watching",
              scan: "complete",
              files: 3,
              chunks: 3,
              unreadable: 0,
            })
            expect(exploreOutput.results[0]).toMatchObject({ path: "docs/billing.md", startLine: 1, endLine: 3 })
            expect(exploreOutput.results[0]!.snippet).toContain("Monthly invoices")
          }),
      )
      expect(existsSync(indexFile(devGlobal))).toBe(true)
    }),
  )

  // Oracle: real PluginInternal hook ordering (OptimizePlugin before RepoSearchTool) across context, compaction,
  // and generate yields REPO_SEARCH_GUIDANCE exactly once per prompt family/agent when repo_search is offered,
  // and leaves off-state prompt text character-for-character identical to the unguided family/agent prompt.
  it.live("composes OptimizePlugin and RepoSearchTool prompt hooks across context, compaction and generate", () =>
    Effect.gen(function* () {
      const project = yield* temp("repo-search-int-prompt-project-")
      const onGlobal = yield* temp("repo-search-int-prompt-on-global-")
      const offGlobal = yield* temp("repo-search-int-prompt-off-global-")
      yield* writeFiles(project, FILES)

      const hookNames = ["context", "compaction", "generate"] as const
      const providerID = Provider.ID.make("test")

      const runSuite = (handles: Handles, withOffered: boolean) =>
        Effect.gen(function* () {
          const session = yield* handles.sessions.create({ location: handles.ref, agent: Agent.defaultID })
          yield* handles.agents.transform((editor) => {
            editor.update(CUSTOM_AGENT_ID, (agent) => {
              agent.system = CUSTOM_AGENT_PROMPT
            })
          })
          const build = (yield* handles.agents.get(Agent.defaultID))!
          const explore = (yield* handles.agents.get(Agent.ID.make("explore")))!
          const buildPolicy = withOffered
            ? PermissionPolicy.fromRules(build.permissions)
            : PermissionPolicy.fromRules(build.permissions, [
                { action: RepoSearchTool.name, resource: "*", effect: "deny" },
              ])
          const explorePolicy = withOffered
            ? PermissionPolicy.fromRules(explore.permissions)
            : PermissionPolicy.fromRules(explore.permissions, [
                { action: RepoSearchTool.name, resource: "*", effect: "deny" },
              ])

          const buildTools = toolMap(yield* handles.tools.snapshot(buildPolicy))
          const exploreTools = toolMap(yield* handles.tools.snapshot(explorePolicy))
          const buildNames = Object.keys(buildTools)
          const exploreNames = Object.keys(exploreTools)

          expect(buildNames.includes(RepoSearchTool.name)).toBe(withOffered)
          expect(exploreNames.includes(RepoSearchTool.name)).toBe(withOffered)

          // No prompt template places tool guidance, so an offered tool's line follows whichever prompt applies.
          const guided = (prompt: string) =>
            withOffered ? `${prompt}\n\n${SessionSystemPrompt.REPO_SEARCH_GUIDANCE}` : prompt

          const cases = [
            {
              label: "gpt",
              agent: Agent.defaultID,
              modelID: "gpt-5",
              initial: SessionSystemPrompt.make(buildNames),
              tools: buildTools,
              expected: guided(SessionSystemPrompt.render(PROMPT_GPT)),
            },
            {
              label: "deepseek",
              agent: Agent.defaultID,
              modelID: "deepseek-v4",
              initial: SessionSystemPrompt.make(buildNames),
              tools: buildTools,
              expected: guided(SessionSystemPrompt.render(PROMPT_DEEPSEEK)),
            },
            {
              label: "explore",
              agent: Agent.ID.make("explore"),
              modelID: "gpt-5",
              initial: explore.system!,
              tools: exploreTools,
              expected: withOffered
                ? `${explore.system!}\n\n${SessionSystemPrompt.REPO_SEARCH_GUIDANCE}`
                : explore.system!,
            },
            {
              label: "custom",
              agent: CUSTOM_AGENT_ID,
              modelID: "kimi-k2",
              initial: CUSTOM_AGENT_PROMPT,
              tools: buildTools,
              expected: withOffered
                ? `${CUSTOM_AGENT_PROMPT}\n\n${SessionSystemPrompt.REPO_SEARCH_GUIDANCE}`
                : CUSTOM_AGENT_PROMPT,
            },
          ] as const

          const outputs: Record<string, string> = {}
          for (const hookName of hookNames) {
            for (const entry of cases) {
              const event: SessionHooks["context"] = {
                sessionID: session.id,
                agent: entry.agent,
                model: Model.Ref.make({ providerID, id: Model.ID.make(entry.modelID) }),
                system: [SystemPart.make(entry.initial)],
                messages: [],
                tools: { ...entry.tools },
                options: {},
              }
              yield* handles.hooks.trigger("session", hookName, event)
              const primary = event.system[0]!.text
              expect(primary).toBe(entry.expected)
              expect(guidanceCount(event.system)).toBe(withOffered ? 1 : 0)
              if (!withOffered) expect(primary).not.toContain("repo_search")
              outputs[`${hookName}:${entry.label}`] = primary
            }
          }
          return outputs
        })

      const onFakes = yield* makeFakes
      const deniedPrompts = yield* withInstance(
        {
          directory: project,
          global: onGlobal,
          channel: "latest",
          embedding: Layer.succeed(RepoSearchEmbedding.Service, onFakes.embedding),
          fakes: onFakes,
        },
        (handles) =>
          Effect.gen(function* () {
            yield* runSuite(handles, true)
            return yield* runSuite(handles, false)
          }),
      )

      const offFakes = yield* makeFakes
      const disabledPrompts = yield* withInstance(
        {
          directory: project,
          global: offGlobal,
          channel: "latest",
          entries: [document({ repo_search: false })],
          embedding: Layer.succeed(RepoSearchEmbedding.Service, offFakes.embedding),
          fakes: offFakes,
        },
        (handles) => runSuite(handles, false),
      )

      // Off-state prompt text with repo_search disabled matches denied-policy off-state verbatim across all hooks.
      expect(disabledPrompts).toEqual(deniedPrompts)
      expect(onFakes.watchList).toEqual([])
      expect(offFakes.watchList).toEqual([])
      expect(offFakes.resolveCalls.count).toBe(0)
      expect(offFakes.embedCalls).toEqual([])
    }),
  )

  // Oracle: with experimental.repo_search: false, the full Instance graph omits repo_search from Build and Explore
  // snapshots, rejects direct invocation, creates no index file, starts no watches, and runs zero embedding work.
  it.live(
    "offers no tool and causes zero index, watch, or embedding side effects when experimental.repo_search is false",
    () =>
      Effect.gen(function* () {
        const project = yield* temp("repo-search-int-off-project-")
        const global = yield* temp("repo-search-int-off-global-")
        yield* writeFiles(project, FILES)

        const fakes = yield* makeFakes
        yield* withInstance(
          {
            directory: project,
            global,
            channel: "latest",
            entries: [document({ repo_search: false })],
            embedding: Layer.succeed(RepoSearchEmbedding.Service, fakes.embedding),
            fakes,
          },
          ({ sessions, tools, agents, flags, ref }) =>
            Effect.gen(function* () {
              expect(flags.current().repo_search.enabled).toBe(false)
              expect((yield* tools.list()).map((tool) => tool.id)).not.toContain(RepoSearchTool.name)

              const build = (yield* agents.get(Agent.defaultID))!
              const explore = (yield* agents.get(Agent.ID.make("explore")))!
              const buildSnapshot = yield* tools.snapshot(PermissionPolicy.fromRules(build.permissions))
              const exploreSnapshot = yield* tools.snapshot(PermissionPolicy.fromRules(explore.permissions))
              expect(buildSnapshot.definitions.map((definition) => definition.name)).not.toContain(RepoSearchTool.name)
              expect(exploreSnapshot.definitions.map((definition) => definition.name)).not.toContain(
                RepoSearchTool.name,
              )

              const session = yield* sessions.create({ location: ref, agent: Agent.defaultID })
              const failed = yield* executeSearch(buildSnapshot, {
                sessionID: session.id,
                agent: Agent.defaultID,
                query: "password hash",
                id: "call-off-rejected",
              }).pipe(Effect.flip)
              expect(failed._tag).toBe("Tool.Error")
            }),
        )

        expect(existsSync(indexFile(global))).toBe(false)
        expect(existsSync(path.dirname(indexFile(global)))).toBe(false)
        expect(fakes.watchList).toEqual([])
        expect(fakes.resolveCalls.count).toBe(0)
        expect(fakes.embedCalls).toEqual([])
        expect(yield* Queue.size(fakes.memoryCalls)).toBe(0)
      }),
  )
})

const isProcessMissing = (pid: number) => {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

describeNative("repo_search full Instance native Arctic acceptance", () => {
  // Oracle: with OPENCODE_TEST_REPO_SEARCH_SNAPSHOT wired into the registered Embeddings snapshotEnv
  // (LOCAL_EMBED_SNAPSHOT), the real Instance -> RepoSearchTool -> RepoSearch -> RepoSearchEmbedding ->
  // createNativeProcessEmbedder worker embeds the 3 fixture files at 768 dimensions, ranks "payment statements"
  // hybrid (not lexical) with docs/billing.md first, persists 3/3 768-dim vectors in the temp SQLite index,
  // and terminates the native worker process on scope disposal.
  it.live(
    "executes hybrid search through real Instance, RepoSearchEmbedding and local Arctic worker with scoped cleanup",
    () =>
      Effect.gen(function* () {
        const model = Embeddings.DEFAULT_EMBEDDING_MODEL
        expect(model).toBeDefined()
        const snapshotEnv = model!.backend.snapshotEnv
        expect(snapshotEnv).toBe("LOCAL_EMBED_SNAPSHOT")

        const project = yield* temp("repo-search-native-project-")
        const realProject = yield* Effect.promise(() => fs.realpath(project))
        const global = yield* temp("repo-search-native-global-")
        yield* writeFiles(project, FILES)

        const fakes = yield* makeFakes
        const broker = createNativeProcessEmbedder()
        const seenPids = new Set<number>()
        const documentsEmbedded = yield* Deferred.make<void>()
        const embedFailure = yield* Deferred.make<never, Error>()
        const counts = { documents: 0 }

        const scopedNativeEmbeddings = Layer.effect(
          Embeddings.Service,
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Effect.promise(() => broker.dispose()))
            return Embeddings.Service.of({
              embed: (input) =>
                Effect.gen(function* () {
                  const native = yield* Effect.tryPromise({
                    try: (signal) =>
                      broker.embed(
                        {
                          backend: input.model.backend,
                          inputs: input.inputs,
                          ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
                          nativeDimensions: input.model.dimensions,
                        },
                        { priority: input.priority, identity: input.identity, signal },
                      ),
                    catch: (cause) =>
                      new Embeddings.UnavailableError({
                        message: cause instanceof Error ? cause.message : String(cause),
                        service: input.model.providerID,
                      }),
                  }).pipe(Effect.tapError((error) => Deferred.fail(embedFailure, new Error(error.message))))
                  for (const pid of broker.pids()) seenPids.add(pid)
                  const expected = input.dimensions ?? input.model.dimensions
                  if (native.vectors.some((vector) => vector.length !== expected)) {
                    const error = new Embeddings.UnavailableError({
                      message: `expected ${expected}-dimensional vectors from ${input.model.ref}`,
                      service: input.model.providerID,
                    })
                    yield* Deferred.fail(embedFailure, new Error(error.message))
                    return yield* error
                  }
                  if (input.priority === "background") {
                    counts.documents += input.inputs.length
                    if (counts.documents >= Object.keys(FILES).length)
                      Deferred.doneUnsafe(documentsEmbedded, Effect.void)
                  }
                  return native
                }),
            })
          }),
        )

        const realEmbeddingLayer = RepoSearchEmbedding.layer().pipe(Layer.provide(scopedNativeEmbeddings))

        const resolvedSpace = yield* withEnv({ [snapshotEnv!]: nativeSnapshot }, () =>
          withInstance(
            {
              directory: project,
              global,
              channel: "latest",
              embedding: realEmbeddingLayer,
              fakes,
            },
            ({ sessions, tools, agents, embedding, index, ref }) =>
              Effect.gen(function* () {
                const resolved = yield* embedding.resolve
                if (!("embedder" in resolved)) return yield* Effect.fail(new Error(resolved.unavailable))
                expect(resolved.embedder.dimensions).toBe(RepoSearchEmbedding.DIMENSIONS)
                expect(resolved.embedder.space).toContain(`${model!.ref}|snapshot=`)
                expect(resolved.embedder.space).toContain(`|dimensions=${RepoSearchEmbedding.DIMENSIONS}|`)

                const build = (yield* agents.get(Agent.defaultID))!
                const snapshot = yield* tools.snapshot(PermissionPolicy.fromRules(build.permissions))
                expect(snapshot.definitions.map((definition) => definition.name)).toContain(RepoSearchTool.name)

                const session = yield* sessions.create({ location: ref, agent: Agent.defaultID })
                const lexical = yield* executeSearch(snapshot, {
                  sessionID: session.id,
                  agent: Agent.defaultID,
                  query: "password hash",
                  id: "call-native-lexical",
                })
                const lexicalOutput = decodeOutput(lexical.output)
                expect(lexicalOutput.method).toBe("lexical")
                expect(lexicalOutput.results[0]!.path).toBe("src/auth.ts")
                expect(lexicalOutput.coverage).toMatchObject({ scan: "complete", files: 3, chunks: 3, unreadable: 0 })

                // Activate the requesting session and wait for real durable SQLite embeddings from the Arctic worker.
                fakes.active.add(session.id)
                yield* Queue.offer(fakes.started, session.id)
                yield* waitForEmbedded({
                  index,
                  root: realProject,
                  space: { space: resolved.embedder.space, dimensions: resolved.embedder.dimensions },
                  expected: Object.keys(FILES).length,
                  ready: documentsEmbedded,
                  failed: embedFailure,
                })

                const semantic = yield* executeSearch(snapshot, {
                  sessionID: session.id,
                  agent: Agent.defaultID,
                  query: "payment statements",
                  limit: 3,
                  id: "call-native-semantic",
                })
                const semanticOutput = decodeOutput(semantic.output)
                expect(semanticOutput.method).toBe("hybrid")
                expect(semanticOutput.reason).toBeUndefined()
                expect(semanticOutput.coverage).toMatchObject({
                  state: "current",
                  watch: "watching",
                  scan: "complete",
                  files: 3,
                  chunks: 3,
                  unreadable: 0,
                  embeddings: { embedded: 3, pending: 0, failed: 0 },
                })
                expect(semanticOutput.results[0]).toMatchObject({
                  path: "docs/billing.md",
                  startLine: 1,
                  endLine: 3,
                })
                expect(semanticOutput.results[0]!.snippet).toContain("Monthly invoices")
                expect(semanticOutput.results[0]!.score).toBeGreaterThan(0)

                return { space: resolved.embedder.space, dimensions: resolved.embedder.dimensions }
              }),
          ),
        )

        // Scoped worker cleanup: real worker spawned during embedding and exited after scope disposal.
        expect(seenPids.size).toBeGreaterThan(0)
        expect(broker.size).toBe(0)
        expect(broker.pids()).toEqual([])
        for (const pid of seenPids) expect(isProcessMissing(pid)).toBe(true)

        // Independent store check on the private temp index confirms 768-dim vector coverage.
        expect(existsSync(indexFile(global))).toBe(true)
        const storedStatus = yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* RepoSearchStore.open(indexFile(global))
            return yield* store.status({ environment: "local", path: realProject }, resolvedSpace)
          }),
        )
        expect(storedStatus).toMatchObject({
          scan: "complete",
          files: 3,
          chunks: 3,
          unreadable: 0,
          embeddings: { embedded: 3, pending: 0, failed: 0 },
        })
      }),
    // Cold ONNX graph SHA-256 hash + native worker boot + Arctic inference on 3 chunks + query.
    { timeout: 120_000 },
  )
})
