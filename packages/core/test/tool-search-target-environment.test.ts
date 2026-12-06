import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import type { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { EnvironmentPath } from "@opencode/core/environment/path"
import { ToolSearch } from "@opencode/core/tool/search"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Ripgrep } from "@opencode/core/ripgrep"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { GlobTool } from "@opencode/core/tool/plugin/glob"
import { GrepTool } from "@opencode/core/tool/plugin/grep"
import { recordingEnvironmentLayer } from "./fixture/environment"
import { elsewhere, machineOptions } from "./fixture/target-environment"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const searchToolsNode = makeLocationNode({
  name: "test/search-target-environment-plugins",
  layer: Layer.effectDiscard(Effect.all([registerToolPlugin(GlobTool.Plugin), registerToolPlugin(GrepTool.Plugin)])),
  deps: [
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Location.node,
    Permission.node,
    Ripgrep.node,
    Tool.node,
  ],
})

const sessionID = Session.ID.make("ses_search_target_environment_test")

describe("search tools", () => {
  // Search runs a ripgrep binary on the server, so a target elsewhere is refused until search can run where the files are.
  it.live("refuse a target in another environment instead of searching this server's disk", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "notes.txt"), "needle\n"))
        const targetSpawns: ChildProcess.Command[] = []
        const sessionSpawns: ChildProcess.Command[] = []
        const target = yield* Layer.build(recordingEnvironmentLayer(targetSpawns))
        const session = yield* Layer.build(recordingEnvironmentLayer(sessionSpawns))
        const recorded = Context.get(target, Environment.Service)
        const other = elsewhere(tmp.path, {
          id: Environment.ID.make("elsewhere"),
          files: recorded.files,
          spawner: recorded.spawner,
          spawnToFile: recorded.spawnToFile,
          ...machineOptions,
        })
        const execute = (registry: Tool.Interface, name: string, input: unknown) =>
          executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: { type: "tool-call", id: `call-${name}`, name, input },
          })

        yield* Effect.gen(function* () {
          const registry = yield* Tool.Service
          for (const [name, input] of [
            ["grep", { pattern: "needle" }],
            ["glob", { pattern: "*.txt" }],
          ] as const) {
            const result = yield* execute(registry, name, input)
            expect(result.status).toBe("error")
            expect(result.error?.message).toBe("Search is not available on elsewhere yet.")
          }
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([Tool.node, searchToolsNode]), [
              ...other.replacements,
              // The session's files are empty, so a path-type check through them would not find the folder.
              Environment.node.replace(
                Layer.succeed(
                  Environment.Service,
                  Environment.Service.of({
                    id: Environment.localID,
                    local: true,
                    available: true,
                    path,
                    files: Environment.makeFiles(Environment.makeMemoryDriver()),
                    spawner: Context.get(session, Environment.Service).spawner,
                    spawnToFile: Context.get(session, Environment.Service).spawnToFile,
                  }),
                ),
              ),
              Config.node.replace(Config.testLayer()),
            ]),
          ),
        )

        expect(targetSpawns).toEqual([])
        expect(sessionSpawns).toEqual([])
      }),
    ),
  )

  // With ripgrep available on the target, results keep the machine's identity: a displayed result
  // addresses the machine it was found on, not a same-named local file.
  it.live("qualify glob and grep results with the target machine's identity", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "notes.txt"), "needle\n"))
        const targetSpawns: ChildProcess.Command[] = []
        const sessionSpawns: ChildProcess.Command[] = []
        const target = yield* Layer.build(recordingEnvironmentLayer(targetSpawns))
        const session = yield* Layer.build(recordingEnvironmentLayer(sessionSpawns))
        const recorded = Context.get(target, Environment.Service)
        const gpu = {
          ...Environment.make(Environment.ID.make("gpu"), Environment.makeMemoryDriver(), machineOptions),
          files: recorded.files,
          spawner: recorded.spawner,
          spawnToFile: recorded.spawnToFile,
          rg: recorded.rg,
        }
        const other = elsewhere(tmp.path, gpu)
        const execute = (registry: Tool.Interface, name: string, input: unknown) =>
          executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: { type: "tool-call", id: `call-${name}`, name, input },
          })

        yield* Effect.gen(function* () {
          const registry = yield* Tool.Service
          const expected = `gpu:${path.join(tmp.path, "notes.txt")}`
          const glob = yield* execute(registry, "glob", { pattern: "*.txt" })
          expect(glob.status).toBe("completed")
          expect(glob.output).toEqual([{ path: expected, type: "file" }])
          expect(glob.content?.[0]?.type === "text" ? glob.content[0].text : "").toBe(expected)
          expect(EnvironmentPath.parse(expected)).toEqual({
            environment: Environment.ID.make("gpu"),
            path: path.join(tmp.path, "notes.txt"),
          })
          const grep = yield* execute(registry, "grep", { pattern: "needle" })
          expect(grep.status).toBe("completed")
          expect(grep.output).toHaveLength(1)
          expect(grep.output?.[0]).toMatchObject({ entry: { path: expected } })
          expect(grep.content?.[0]?.type === "text" ? grep.content[0].text : "").toContain(`${expected}:`)
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([Tool.node, searchToolsNode]), [
              ...other.replacements,
              Environment.node.replace(
                Layer.succeed(
                  Environment.Service,
                  Environment.Service.of({
                    id: Environment.localID,
                    local: true,
                    available: true,
                    path,
                    files: Environment.makeFiles(Environment.makeMemoryDriver()),
                    spawner: Context.get(session, Environment.Service).spawner,
                    spawnToFile: Context.get(session, Environment.Service).spawnToFile,
                  }),
                ),
              ),
              Config.node.replace(Config.testLayer()),
            ]),
          ),
        )
      }),
    ),
  )

  it.live("resultPath qualifies machine results with the target's own path rules", () =>
    Effect.sync(() => {
    const win = { machine: Environment.ID.make("win"), environment: { path: path.win32 } as Environment.Interface }
    const remote = ToolSearch.resultPath(win, "C:\\work", "example.ts", "/home/user/project")
    expect(remote.display).toBe("win:C:/work/example.ts")
    expect(remote.path).toBe("win:C:/work/example.ts")
    expect(EnvironmentPath.parse(remote.display)).toEqual({
      environment: Environment.ID.make("win"),
      path: "C:/work/example.ts",
    })
    const local = ToolSearch.resultPath(
      { environment: { path } as Environment.Interface },
      "/home/user/project/src",
      "example.ts",
      "/home/user/project",
    )
      expect(local).toEqual({ path: path.join("src", "example.ts"), display: "/home/user/project/src/example.ts" })
    }),
  )
})

