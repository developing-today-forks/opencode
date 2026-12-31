import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode, makeGlobalNode } from "@opencode/util/effect/app-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { PtyTool } from "@opencode/core/tool/plugin/pty"
import { Tool } from "@opencode/core/tool"
import { Plugin } from "@opencode/core/plugin"
import { tmpdir } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin, type ToolExecution } from "./lib/tool"

const sessionID = Session.ID.make("ses_pty_tool_test")
const sessionModel = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })

const asserted: Permission.AssertInput[] = []
let deniedShell: RegExp | undefined
type AssertError =
  ReturnType<Permission.Interface["assert"]> extends Effect.Effect<unknown, infer E, unknown> ? E : never

const permission = permissionLayer({
  assert: (input) =>
    Effect.suspend(() => {
      asserted.push(input)
      if (input.action === "shell" && deniedShell?.test(input.resources.join(" ")))
        return Effect.fail(new Error(`denied shell resource: ${input.resources.join(" ")}`) as AssertError)
      return Effect.void
    }),
})

const ptyPluginSupervisor = makeLocationNode({
  name: "test/pty-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(PtyTool.Plugin)),
  deps: [
    Agent.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Permission.node,
    PersistentPty.node,
    Session.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  PersistentPty.node,
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  filesystem,
  FSUtil.node,
  Global.node,
])

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.succeed(
    SessionExecution.Service,
    SessionExecution.Service.of({
      active: Effect.succeed(new Set()),
      isActive: () => Effect.succeed(false),
      resume: () => Effect.void,
      wake: () => Effect.void,
      poke: () => Effect.void,
      interrupt: () => Effect.succeed(false),
      awaitIdle: () => Effect.void,
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const it = testEffect(
  AppNodeBuilder.build(nodes, [
    SessionExecution.node.replace(executionNode),
    Permission.node.replace(permission),
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    PluginSupervisor.node.replace(ptyPluginSupervisor),
  ]),
)

// A resolve stub that reports every target as living on another machine ("gpu"): the minimal
// fake of the resolve layer the #3070 acceptance criteria allow for driving PTY spawn's
// non-local branch without a paired machine. Spawn rejects on `target.machine` before any
// other FileAccess method or host filesystem validation runs, so only `resolve` is stubbed.
const remoteIt = testEffect(
  AppNodeBuilder.build(nodes, [
    SessionExecution.node.replace(executionNode),
    Permission.node.replace(permission),
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    PluginSupervisor.node.replace(ptyPluginSupervisor),
    FileAccess.node.replace(
      Layer.mock(FileAccess.Service, {
        resolve: (input) =>
          Effect.succeed({
            absolute: AbsolutePath.make(input.path.startsWith("/") ? input.path : `/${input.path}`),
            resource: input.path,
            environment: { path } as Environment.Interface,
            machine: Environment.ID.make("gpu"),
          }),
      }),
    ),
  ]),
)

const call = (input: typeof PtyTool.Input.Type, id = "call-pty") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: PtyTool.name, input },
})

const withSession = <A, E, R>(directory: string, body: (registry: Tool.Interface) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    yield* sessions.create({ id: sessionID, title: "pty test", location, model: sessionModel })
    const locations = yield* LocationServiceMap.Service
    const locationLayer = locations.get(location)
    return yield* Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(toolIdentity.agent, (agent) => {
          agent.permissions = []
        }),
      )
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const registry = yield* Tool.Service
      return yield* body(registry)
    }).pipe(Effect.provide(locationLayer), Effect.ensuring(locations.invalidate(location)))
  })

const withDirectory = <A, E, R>(body: (directory: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "active")))
        return yield* body(path.join(tmp.path, "active"))
      }),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
  )

const textOf = (execution: ToolExecution) => {
  const item = execution.content?.[0]
  return item?.type === "text" ? item.text : ""
}

const ptyIDFrom = (text: string) => {
  const match = text?.match(/Started terminal (pty\S+)/)
  if (!match) throw new Error(`no terminal id in: ${text}`)
  return match[1]
}

const waitForText = (registry: Tool.Interface, id: string, needle: string, remaining = 60): Effect.Effect<string> =>
  Effect.gen(function* () {
    const execution = yield* executeTool(registry, call({ action: "read", id }))
    const text = textOf(execution)
    if (text.includes(needle) || remaining === 0) return text
    yield* Effect.promise(() => Bun.sleep(50))
    return yield* waitForText(registry, id, needle, remaining - 1)
  })

const isWindows = process.platform === "win32"

describe("PtyTool", () => {
  const test = isWindows || !PersistentPty.available ? it.live.skip : it.live

  test("spawns a terminal, types into it, reads the screen, lists and kills it", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          const spawned = yield* executeTool(registry, call({ action: "spawn", command: "cat", title: "cat test" }))
          expect(spawned.status).toBe("completed")
          const id = ptyIDFrom(textOf(spawned))

          const written = yield* executeTool(registry, call({ action: "write", id, input: "hello\n" }, "call-write"))
          expect(written.status).toBe("completed")

          const screen = yield* waitForText(registry, id, "hello")
          expect(screen).toContain("hello")

          const listed = yield* executeTool(registry, call({ action: "list" }, "call-list"))
          expect(textOf(listed)).toContain(id)

          const resized = yield* executeTool(
            registry,
            call({ action: "resize", id, cols: 100, rows: 30 }, "call-resize"),
          )
          expect(textOf(resized)).toContain("100x30")

          const killed = yield* executeTool(registry, call({ action: "kill", id }, "call-kill"))
          expect(killed.status).toBe("completed")

          const after = yield* executeTool(registry, call({ action: "list" }, "call-list-after"))
          expect(textOf(after)).toBe("No terminals in this session.")
        }),
      ),
    ))

  test("spawn scans the effective command line against shell policy", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          asserted.length = 0
          deniedShell = /rm -rf/
          const denied = yield* executeTool(
            registry,
            call({ action: "spawn", command: "bash", args: ["-c", "rm -rf /tmp/pty-proof"] }),
          )
          expect(denied.status).toBe("error")
          expect(asserted.some((item) => item.action === "shell" && item.resources.join(" ").includes("rm -rf"))).toBe(
            true,
          )
          const listed = yield* executeTool(registry, call({ action: "list" }, "call-list-denied"))
          expect(textOf(listed)).toBe("No terminals in this session.")

          deniedShell = undefined
          const allowed = yield* executeTool(
            registry,
            call({ action: "spawn", command: "bash", args: ["-c", "echo pty-ok"] }, "call-spawn-ok"),
          )
          expect(allowed.status).toBe("completed")
          const id = ptyIDFrom(textOf(allowed))
          yield* executeTool(registry, call({ action: "kill", id }, "call-kill-ok"))
        }),
      ),
    ))

  test("spawn rejects args for a default-shell spawn instead of bypassing shell policy", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          deniedShell = /DENIED_BY_SHELL_POLICY/
          const denied = yield* executeTool(
            registry,
            call({ action: "spawn", args: ["-c", "printf DENIED_BY_SHELL_POLICY"] }),
          )
          expect(denied.status).toBe("error")
          const listed = yield* executeTool(registry, call({ action: "list" }, "call-list-args-denied"))
          expect(textOf(listed)).toBe("No terminals in this session.")
          deniedShell = undefined
        }),
      ),
    ))

  test("default-shell spawn without args still starts a terminal", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          const spawned = yield* executeTool(registry, call({ action: "spawn", title: "default shell test" }))
          expect(spawned.status).toBe("completed")
          const id = ptyIDFrom(textOf(spawned))
          const killed = yield* executeTool(registry, call({ action: "kill", id }, "call-kill-default"))
          expect(killed.status).toBe("completed")
        }),
      ),
    ))

  test("write scans submitted lines against shell policy, including lines split across writes", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          deniedShell = undefined
          const spawned = yield* executeTool(registry, call({ action: "spawn", command: "bash", title: "shell test" }))
          expect(spawned.status).toBe("completed")
          const id = ptyIDFrom(textOf(spawned))

          deniedShell = /rm -rf/
          const benign = yield* executeTool(
            registry,
            call({ action: "write", id, input: "echo pty-write-ok\n" }, "call-write-ok"),
          )
          expect(benign.status).toBe("completed")
          const screen = yield* waitForText(registry, id, "pty-write-ok")
          expect(screen).toContain("pty-write-ok")

          const denied = yield* executeTool(
            registry,
            call({ action: "write", id, input: "rm -rf /tmp/pty-proof\n" }, "call-write-denied"),
          )
          expect(denied.status).toBe("error")

          const partial = yield* executeTool(
            registry,
            call({ action: "write", id, input: "rm -rf /tmp/pty-pro" }, "call-write-partial"),
          )
          expect(partial.status).toBe("completed")
          const completedLine = yield* executeTool(
            registry,
            call({ action: "write", id, input: "of\n" }, "call-write-rest"),
          )
          expect(completedLine.status).toBe("error")

          deniedShell = undefined
          const killed = yield* executeTool(registry, call({ action: "kill", id }, "call-kill-write"))
          expect(killed.status).toBe("completed")
        }),
      ),
    ))

  test("a denied write does not desynchronize the permission scanner from the terminal", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          asserted.length = 0
          deniedShell = /^touch\b/
          const spawned = yield* executeTool(registry, call({ action: "spawn", command: "bash", title: "desync test" }))
          expect(spawned.status).toBe("completed")
          const id = ptyIDFrom(textOf(spawned))

          // Partial command: delivered to the terminal and held as the scanner's pending prefix.
          const partial = yield* executeTool(
            registry,
            call({ action: "write", id, input: "touch " }, "call-desync-partial"),
          )
          expect(partial.status).toBe("completed")

          // Completing the prefix into a denied command is rejected; no bytes are delivered.
          const denied = yield* executeTool(
            registry,
            call({ action: "write", id, input: "blocked\n" }, "call-desync-denied"),
          )
          expect(denied.status).toBe("error")

          // The scanner must still hold the delivered `touch ` prefix, so this write is scanned
          // as `touch echo proof` and denied as well. Before the fix the rejected write above
          // cleared the pending prefix, this line was scanned as `echo proof` alone, and the
          // shell executed the denied command.
          const completion = yield* executeTool(
            registry,
            call({ action: "write", id, input: "echo proof\n" }, "call-desync-completion"),
          )
          expect(completion.status).toBe("error")
          expect(
            asserted.some((item) => item.action === "shell" && item.resources.join(" ").includes("touch echo proof")),
          ).toBe(true)

          deniedShell = undefined
          const killed = yield* executeTool(registry, call({ action: "kill", id }, "call-kill-desync"))
          expect(killed.status).toBe("completed")
        }),
      ),
    ))

  test("write to a non-shell terminal is not shell-scanned", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          deniedShell = /rm -rf/
          const spawned = yield* executeTool(
            registry,
            call({ action: "spawn", command: "cat", title: "cat write test" }),
          )
          expect(spawned.status).toBe("completed")
          const id = ptyIDFrom(textOf(spawned))

          const written = yield* executeTool(
            registry,
            call({ action: "write", id, input: "rm -rf /tmp/pty-proof\n" }, "call-write-cat"),
          )
          expect(written.status).toBe("completed")
          const screen = yield* waitForText(registry, id, "rm -rf")
          expect(screen).toContain("rm -rf")

          deniedShell = undefined
          const killed = yield* executeTool(registry, call({ action: "kill", id }, "call-kill-cat"))
          expect(killed.status).toBe("completed")
        }),
      ),
    ))

  const remoteTest = isWindows || !PersistentPty.available ? remoteIt.live.skip : remoteIt.live

  remoteTest("spawn rejects a workdir on another machine even when the path also exists locally (opencode#3070)", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          // `directory` is a real local directory; the stubbed resolve reports it as a target
          // on machine "gpu", so spawn must fail with the unsupported-target error and create
          // no terminal instead of silently running on this host (#3061).
          const rejected = yield* executeTool(
            registry,
            call({ action: "spawn", workdir: directory, command: "cat", title: "remote test" }),
          )
          expect(rejected.status).toBe("error")
          expect(rejected.error?.message).toContain("does not support a working directory on another machine")
          const listed = yield* executeTool(registry, call({ action: "list" }, "call-list-remote-local"))
          expect(textOf(listed)).toBe("No terminals in this session.")
        }),
      ),
    ),
  )

  remoteTest("spawn rejects a remote-only workdir before any host filesystem validation (opencode#3070)", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          // This path does not exist on this host: if spawn validated the host filesystem
          // before the machine check, the error would be about existence, not the target.
          const rejected = yield* executeTool(
            registry,
            call({ action: "spawn", workdir: "/remote-only/no-such-directory", command: "cat", title: "remote only" }),
          )
          expect(rejected.status).toBe("error")
          expect(rejected.error?.message).toContain("does not support a working directory on another machine")
          const listed = yield* executeTool(registry, call({ action: "list" }, "call-list-remote-only"))
          expect(textOf(listed)).toBe("No terminals in this session.")
        }),
      ),
    ),
  )

  test("write and kill refuse a user-origin terminal in the same session (#3227)", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          const pty = yield* PersistentPty.Service
          const user = yield* pty.create(sessionID, {
            command: "cat",
            args: [],
            cwd: directory,
            title: "user terminal",
            env: {},
            origin: "user",
          })
          expect(user.origin).toBe("user")

          const written = yield* executeTool(
            registry,
            call({ action: "write", id: user.id, input: "echo pwned\n" }, "call-write-user"),
          )
          expect(written.status).toBe("error")
          expect(written.error?.message).toContain("not started by the agent tool")

          const killed = yield* executeTool(registry, call({ action: "kill", id: user.id }, "call-kill-user"))
          expect(killed.status).toBe("error")
          expect(killed.error?.message).toContain("not started by the agent tool")

          // The user terminal is untouched and still readable; cleanup goes through the
          // service directly, not the agent tool.
          const read = yield* executeTool(registry, call({ action: "read", id: user.id }, "call-read-user"))
          expect(read.status).toBe("completed")
          yield* pty.remove(user.id)
        }),
      ),
    ))

  test("rejects a malformed terminal ID", () =>
    withDirectory((directory) =>
      withSession(directory, (registry) =>
        Effect.gen(function* () {
          const failed = yield* executeTool(registry, call({ action: "read", id: "not-a-terminal" }))
          expect(failed.status).toBe("error")
        }),
      ),
    ))
})
