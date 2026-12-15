// Child process for the repo_search output-bound sweep. One real tool snapshot (real store, source, ripgrep and
// rendering; controlled embedding, activity and watch) answers a query once per tool_output.max_bytes budget and
// reports each content as one JSON line on stdout. A budget whose rendering never returns (a synchronous spin)
// stops all further output, so the parent's per-budget deadline names it instead of freezing the test runner.
//
// Protocol: {"type":"ready",...} after the harness booted and answered once with the default budget, then
// {"type":"start","limit"} and {"type":"done","limit",...} per budget, then {"type":"end"}. Lines are written
// with fs.writeSync, so a line announced before a spin is already flushed.
import fs from "node:fs"
import path from "node:path"
import { assertSafeInheritedTestEnv } from "../../../../script/test-env-guard"

// Scrub inherited overrides before any OpenCode module is imported, and refuse anything but the isolated test home.
for (const name of ["OPENCODE_DB", "OPENCODE_DATA_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"])
  delete process.env[name]
process.env.OPENCODE_DB = ":memory:"
assertSafeInheritedTestEnv(process.env)
if (!process.env.OPENCODE_TEST_HOME) {
  fs.writeSync(2, "refusing to run outside packages/core/script/test.ts: OPENCODE_TEST_HOME is unset\n")
  process.exit(2)
}

const { Context, Effect, Layer, Schema, Stream } = await import("effect")
const { App } = await import("@opencode/core/app")
const { Config } = await import("@opencode/core/config")
const { AppNodeBuilder } = await import("@opencode/core/effect/app-node-builder")
const { Environment } = await import("@opencode/core/environment/index")
const { FileAccess } = await import("@opencode/core/file-access")
const { Watcher } = await import("@opencode/core/filesystem/watcher")
const { Flag } = await import("@opencode/core/flag")
const { Location } = await import("@opencode/core/location")
const { Permission } = await import("@opencode/core/permission")
const { RepoSearch } = await import("@opencode/core/repo-search")
const { RepoSearchEmbedding } = await import("@opencode/core/repo-search-embedding")
const { AbsolutePath } = await import("@opencode/core/schema")
const { Session } = await import("@opencode/core/session")
const { Tool } = await import("@opencode/core/tool")
const { RepoSearchTool } = await import("@opencode/core/tool/plugin/repo-search")
const { Document, Info } = await import("@opencode/schema/config")
const { makeLocationNode } = await import("@opencode/util/effect/app-node")
const { LayerNode } = await import("@opencode/util/effect/layer-node")
const { Global } = await import("@opencode/util/global")
const { location } = await import("./location")
const { permissionLayer } = await import("../lib/permission")
const { executeTool, registerToolPlugin, toolIdentity } = await import("../lib/tool")

const [project, globalRoot, budgetsText] = process.argv.slice(2)
const budgets = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Int)))(budgetsText)
const send = (message: object) => fs.writeSync(1, `__REPO_SEARCH_OUTPUT__${JSON.stringify(message)}\n`)

const pluginNode = makeLocationNode({
  name: "test/repo-search-output-child",
  layer: Layer.effectDiscard(registerToolPlugin(RepoSearchTool.Plugin)),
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

await Effect.gen(function* () {
  const configContext = yield* Layer.build(Config.testLayer([]))
  const config = Context.get(configContext, Config.Test)
  yield* Effect.gen(function* () {
    const registry = yield* Tool.Service
    const run = (id: string, maxBytes?: number) =>
      Effect.gen(function* () {
        yield* config.setEntries(
          maxBytes === undefined
            ? []
            : [new Document({ type: "document", info: new Info({ tool_output: { max_bytes: maxBytes } }) })],
        )
        const result = yield* executeTool(registry, {
          sessionID: Session.ID.make("ses_repo_search_output_child"),
          ...toolIdentity,
          call: { type: "tool-call" as const, id, name: "repo_search", input: { query: "invoices" } },
        })
        const first = result.content?.[0]
        return {
          status: result.status,
          content: first?.type === "text" ? first.text : "",
          ...(result.error ? { error: result.error.message } : {}),
        }
      })
    send({ type: "ready", ...(yield* run("call-ready")) })
    for (const limit of budgets) {
      send({ type: "start", limit })
      send({ type: "done", limit, ...(yield* run(`call-${limit}`, limit)) })
    }
    send({ type: "end" })
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, pluginNode]), [
        Config.node.replace(Layer.succeedContext(configContext)),
        App.node.replace(App.layer({ channel: "latest" })),
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(project!) }))),
        ),
        Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
        Global.node.replace(
          Global.layerWith({
            data: path.join(globalRoot!, "data"),
            cache: path.join(globalRoot!, "cache"),
            config: path.join(globalRoot!, "config"),
            state: path.join(globalRoot!, "state"),
            tmp: path.join(globalRoot!, "tmp"),
            bin: path.join(globalRoot!, "cache", "bin"),
            log: path.join(globalRoot!, "data", "log"),
            repos: path.join(globalRoot!, "data", "repos"),
          }),
        ),
        // Keyword ranking only and no background work: this child measures rendering, not embedding.
        RepoSearchEmbedding.node.replace(
          Layer.succeed(
            RepoSearchEmbedding.Service,
            RepoSearchEmbedding.Service.of({
              resolve: Effect.succeed({ unavailable: "no local embedding model in the output-bound child" }),
            }),
          ),
        ),
        RepoSearch.signalsNode.replace(
          Layer.succeed(
            RepoSearch.Signals,
            RepoSearch.Signals.of({
              active: Effect.succeed(new Set<string>()),
              started: Stream.never,
              memory: Effect.succeed(undefined),
            }),
          ),
        ),
        Watcher.node.replace(
          Layer.succeed(
            Watcher.Service,
            Watcher.Service.of({
              subscribe: (_input, onReady = Effect.void) =>
                Effect.succeed(Stream.unwrap(onReady.pipe(Effect.as(Stream.never)))),
            }),
          ),
        ),
      ]),
    ),
  )
}).pipe(Effect.scoped, Effect.runPromise)

process.exit(0)
