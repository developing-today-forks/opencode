import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { CodeModeNetwork } from "@opencode/core/codemode/network"
import { Automation } from "@opencode/core/automation"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Plugin } from "@opencode/core/plugin/service"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { Config } from "@opencode/core/config"
import { ConfigAgentDocuments } from "@opencode/core/config/agent-documents"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { FSUtil } from "@opencode/util/fs-util"
import authorityFixture from "./fixture/automation-authority.json"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { AbsolutePath } from "@opencode/schema/schema"
import { Tool } from "@opencode/schema/tool"
import { Workspace } from "@opencode/core/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Cause, Clock, DateTime, Effect, Exit, Fiber, Layer, Result, Schedule, Schema } from "effect"
import { rm } from "node:fs/promises"
import path from "node:path"
import { offlineModels } from "./fixture/models"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const appLayer = AppNodeBuilder.build(
  LayerNode.group([Automation.node, Bus.node, Database.node, Instance.node, Session.node]),
  [
    offlineModels,
    PersistentPty.node.replace(disabledPersistentPtyLayer),
    SessionExecution.node.replace(
      Layer.mock(SessionExecution.Service, { wake: () => Effect.die("Shell actions must not wake a session") }),
    ),
  ],
)
const it = testEffect(appLayer)
const noFullCodeModeIt = testEffect(appLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "-full_codemode"))))

// Oracle: a plugin's loaded scoped deny remains authoritative over earlier global allows.
it.live("preserves a loaded agent's scoped deny for native shell authorization", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        }),
      ),
    )
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ location: { directory }, agent: Agent.defaultID })
    const instances = yield* Instance.Service
    yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.defaultID, (agent) => {
          agent.permissions.push({ action: "shell", resource: "echo blocked", effect: "deny" })
        }),
      )
    }).pipe(instances.provide(session))
    const automations = yield* Automation.Service
    const result = yield* automations
      .create({
        sessionID: session.id,
        name: "loaded deny",
        trigger,
        action: { type: "shell", command: "echo blocked" },
      })
      .pipe(Effect.result)
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "Permission.BlockedError", permission: "shell" } })
    expect(yield* automations.list()).toEqual([])
  }),
)

// Oracle: builtin registration is not config readiness. Its default allow must
// not admit a native command while configuration still explicitly denies it.
it.live("checks config when builtins are registered before the config agent transform", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          permissions: [{ action: "shell", resource: "*", effect: "deny" }],
        }),
      ),
    )
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ location: { directory }, agent: Agent.defaultID })
    const instances = yield* Instance.Service
    yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const agents = yield* Agent.Service
      // Reproduce the actual intermediate registry using the actual builtin transform.
      yield* agents.transform((editor) => {
        editor.remove(Agent.defaultID)
        AgentPlugin.initialize(editor)
      })
      const partial = yield* agents.get(Agent.defaultID)
      expect(partial).toBeDefined()
      expect(
        Permission.Policy.evaluateAll(Permission.Policy.fromRules(partial!.permissions), "shell", ["echo blocked"]),
      ).toBe("allow")
    }).pipe(instances.provide(session))
    const automations = yield* Automation.Service
    const result = yield* automations
      .create({
        sessionID: session.id,
        name: "partial registry",
        trigger,
        action: { type: "shell", command: "echo blocked" },
      })
      .pipe(Effect.result)
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "Permission.BlockedError", permission: "shell" } })
    expect(yield* automations.list()).toEqual([])
  }),
)

const authorityCases = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      state: Schema.Literals(["cold", "partial", "loaded"]),
      kind: Schema.Literals(["configured", "plugin-only", "builtin"]),
      override: Schema.Literals(["none", "allow", "deny"]),
      expected: Schema.Literals(["allowed", "denied", "unavailable"]),
      global: Schema.optional(Schema.Literals(["allow", "deny"])),
    }),
  ),
)(authorityFixture)

it.effect("native authority matrix is exhaustive", () =>
  Effect.sync(() => {
    expect(authorityCases).toHaveLength(28)
    const combinations = authorityCases.filter((row) => row.global === undefined)
    expect(combinations).toHaveLength(27)
    expect(new Set(combinations.map((row) => `${row.state}/${row.kind}/${row.override}`)).size).toBe(27)
  }),
)

// Oracle: global shell allow, configured worker deny, and last session override.
// A plugin-only agent is unavailable only while it is absent from the registry.
for (const row of authorityCases)
  it.live(
    `native authority ${row.state}/${row.kind}/session-${row.override}${row.global ? `/global-${row.global}` : ""}`,
    () =>
      Effect.gen(function* () {
        const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
        yield* Effect.promise(() =>
          Bun.write(
            path.join(directory, "opencode.json"),
            JSON.stringify({
              permissions: [{ action: "shell", resource: "*", effect: row.global ?? "allow" }],
              agents: { worker: { permissions: [{ action: "shell", resource: "*", effect: "deny" }] } },
            }),
          ),
        )
        const id =
          row.kind === "builtin" ? Agent.defaultID : Agent.ID.make(row.kind === "configured" ? "worker" : "plugin-only")
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          location: { directory },
          agent: id,
          permissions: row.override === "none" ? [] : [{ action: "shell", resource: "*", effect: row.override }],
        })
        const instances = yield* Instance.Service
        yield* Effect.gen(function* () {
          yield* Plugin.awaitActivation
          const agents = yield* Agent.Service
          const config = yield* Config.Service
          const fs = yield* FSUtil.Service
          const documents = (yield* Effect.forEach(yield* config.entries(), (entry) =>
            ConfigAgentDocuments.expandEntry(fs, entry),
          )).flat()
          yield* agents.transform((editor) => {
            for (const current of editor.list()) editor.remove(current.id)
            if (row.state === "cold") return
            AgentPlugin.initialize(editor)
            if (row.kind !== "builtin") editor.update(id, () => {})
            if (row.state === "loaded") ConfigAgentPlugin.apply(editor, documents, directory)
          })
          const registered = yield* agents.get(id)
          if (row.state === "cold") expect(registered).toBeUndefined()
          else expect(registered).toBeDefined()
          if (row.kind === "plugin-only") expect(documents.some((document) => document.info.agents?.[id])).toBe(false)
        }).pipe(instances.provide(session))
        const automations = yield* Automation.Service
        const result = yield* automations
          .create({
            sessionID: session.id,
            name: "authority matrix",
            trigger,
            action: { type: "shell", command: "echo authority-matrix" },
          })
          .pipe(Effect.result)
        if (Result.isSuccess(result)) yield* automations.remove(result.success.id)
        if (row.expected === "allowed") expect(Result.isSuccess(result)).toBe(true)
        if (row.expected === "denied")
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Permission.BlockedError", permission: "shell" },
          })
        if (row.expected === "unavailable")
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "Automation.InvalidError",
              reason: expect.stringContaining("agent is not currently available"),
            },
          })
        expect(yield* automations.list({ sessionID: session.id })).toEqual([])
      }),
  )

const command = "echo automation-output; exit 7"
const trigger = { type: "every", every: "1 hour" } as const

it.live("approves the fixed command once and records a failed exit without waking a session", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() =>
      Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ permission: { shell: "ask" } })),
    )
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ location: { directory } })
    const instances = yield* Instance.Service
    const automations = yield* Automation.Service
    const invocation = Permission.invocation({
      sessionID: session.id,
      agent: Agent.defaultID,
      messageID: SessionMessage.ID.make("msg_automation_shell"),
      id: Tool.CallID.make("automation_create"),
    })
    const create = yield* automations
      .create({ name: "shell test", sessionID: session.id, trigger, action: { type: "shell", command } }, invocation)
      .pipe(Effect.forkChild)

    yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const asks = yield* permission
        .forSession(session.id)
        .pipe(
          Effect.repeat({ until: (asks) => asks.length > 0, schedule: Schedule.spaced("10 millis") }),
          Effect.timeout("10 seconds"),
        )
      expect(asks).toMatchObject([
        {
          action: "shell",
          // PowerShell treats `exit` as a language statement, not a separate permission resource.
          resources: expect.arrayContaining(["echo automation-output"]),
          metadata: { automation: "shell test", trigger, unattended: true, command },
          source: invocation.source,
        },
      ])
      expect(asks[0]?.save).toBeUndefined()
      for (const ask of asks) yield* permission.reply({ requestID: ask.id, reply: "once" })
    }).pipe(instances.provide(session))

    const created = yield* Fiber.join(create)
    const database = yield* Database.Service
    yield* database.db
      .update(AutomationTable)
      .set({ next_due_at: yield* Clock.currentTimeMillis })
      .where(eq(AutomationTable.id, created.id))
      .run()
    yield* automations.tick
    const ran = yield* automations
      .get(created.id)
      .pipe(
        Effect.repeat({ until: (row) => row.lastOutput !== undefined, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("10 seconds"),
      )
    expect(ran).toMatchObject({
      status: "active",
      runCount: 1,
      lastOutcome: "failed",
      lastOutput: expect.stringMatching(/^Exit code: 7\s+automation-output/),
    })
    expect(yield* database.db.select().from(SessionInboxTable).all()).toEqual([])
  }),
)

it.live("reports a manual shell run as running until its command exits", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory },
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    })
    const automations = yield* Automation.Service
    const created = yield* automations.create({
      name: "slow",
      sessionID: session.id,
      trigger,
      // `sleep 1` works in both POSIX shells and PowerShell.
      action: { type: "shell", command: "sleep 1; echo slow-done" },
    })
    expect(created.running).toBeUndefined()

    // runNow returns once the command launches, while it still runs.
    expect(yield* automations.runNow(created.id)).toMatchObject({ runCount: 1, running: true })
    expect((yield* automations.list()).find((row) => row.id === created.id)?.running).toBe(true)

    const finished = yield* automations
      .get(created.id)
      .pipe(
        Effect.repeat({ until: (row) => row.running === undefined, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("10 seconds"),
      )
    expect(finished).toMatchObject({ lastOutcome: "fired", lastOutput: expect.stringContaining("slow-done") })

    // A command past the automation's timeout is stopped and fails the run; the next run still goes ahead.
    const limited = yield* automations.create({
      name: "limited",
      sessionID: session.id,
      trigger,
      action: { type: "shell", command: "sleep 30; echo late" },
      timeout: "1 second",
    })
    expect(limited.timeout).toBe("1 second")
    yield* automations.runNow(limited.id)
    const stopped = yield* automations
      .get(limited.id)
      .pipe(
        Effect.repeat({ until: (row) => row.running === undefined, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("10 seconds"),
      )
    expect(stopped).toMatchObject({
      status: "active",
      runCount: 1,
      lastOutcome: "failed",
      lastOutput: "Timed out after 1 second",
    })
    expect(yield* automations.runNow(limited.id)).toMatchObject({ runCount: 2, running: true })
  }),
)

it.live("pauses a command whose session becomes confined to a workspace environment", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() => Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ automations: true })))
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory },
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    })
    const automations = yield* Automation.Service
    const created = yield* automations.create({
      name: "confined",
      sessionID: session.id,
      trigger,
      action: { type: "shell", command: "echo should-not-run" },
    })

    // This fixture does not run the session inbox. Project the move directly.
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Moved, {
      sessionID: session.id,
      location: { directory, workspaceID: Workspace.ID.make("wrk_automation_shell") },
      projectID: session.projectID,
    })

    const database = yield* Database.Service
    yield* database.db
      .update(AutomationTable)
      .set({ next_due_at: yield* Clock.currentTimeMillis })
      .where(eq(AutomationTable.id, created.id))
      .run()
    yield* automations.tick
    expect(yield* automations.get(created.id)).toMatchObject({
      status: "paused",
      runCount: 0,
      lastOutput: "The session that authorized this command runs in a workspace environment",
    })
  }),
)

it.live("uses the saved location after the creating session moves and pauses if that directory disappears", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const destination = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() => Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ automations: true })))
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory },
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    })
    const automations = yield* Automation.Service
    const created = yield* automations.create({
      name: "saved location",
      sessionID: session.id,
      trigger,
      action: { type: "shell", command: "echo automation-output" },
    })
    const directories: string[] = []
    const instances = yield* Instance.Service
    yield* Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("shell", "create.before", (input) =>
        Effect.sync(() => {
          directories.push(input.cwd)
        }),
      )
    }).pipe(instances.provide(session))

    // This fixture does not run the session inbox. Project the move directly.
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Moved, {
      sessionID: session.id,
      location: { directory: destination },
      projectID: session.projectID,
    })
    expect((yield* sessions.get(session.id)).location.directory).toBe(destination)

    const database = yield* Database.Service
    const tick = Effect.gen(function* () {
      yield* database.db
        .update(AutomationTable)
        .set({ next_due_at: yield* Clock.currentTimeMillis })
        .where(eq(AutomationTable.id, created.id))
        .run()
      yield* automations.tick
    })
    yield* tick
    const ran = yield* automations
      .get(created.id)
      .pipe(
        Effect.repeat({ until: (row) => row.lastOutput !== undefined, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("10 seconds"),
      )
    expect(ran).toMatchObject({ lastOutcome: "fired", lastOutput: expect.stringContaining("automation-output") })
    expect(directories).toEqual([directory])

    yield* Effect.promise(() => rm(directory, { recursive: true, force: true }))
    yield* tick
    expect(yield* automations.get(created.id)).toMatchObject({
      status: "paused",
      runCount: 1,
      lastOutput: `Directory no longer exists: ${directory}`,
    })
    expect(directories).toEqual([directory])
  }),
)

it.live("rejects a shell action that changes to a denied external directory", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          permission: { shell: "allow", external_directory: "deny" },
        }),
      ),
    )
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ location: { directory } })
    const automations = yield* Automation.Service
    const error = yield* automations
      .create(
        {
          name: "outside",
          sessionID: session.id,
          trigger,
          action: { type: "shell", command: "cd ..; echo outside" },
        },
        Permission.invocation({
          sessionID: session.id,
          agent: Agent.defaultID,
          messageID: SessionMessage.ID.make("msg_external_directory"),
          id: Tool.CallID.make("automation_create"),
        }),
      )
      .pipe(Effect.flip)
    expect(error).toMatchObject({
      _tag: "Permission.BlockedError",
      permission: "external_directory",
    })
    expect(yield* automations.list()).toEqual([])
  }),
)

it.live("scheduled code uses session capabilities after one-time approval", () =>
  Effect.gen(function* () {
    // The fixture server is on loopback, which this fork's Code Mode fetch refuses unless the host operator opts in (#2310).
    const previous = process.env[CodeModeNetwork.ALLOW_PRIVATE_NETWORK_ENV]
    process.env[CodeModeNetwork.ALLOW_PRIVATE_NETWORK_ENV] = "1"
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env[CodeModeNetwork.ALLOW_PRIVATE_NETWORK_ENV]
        else process.env[CodeModeNetwork.ALLOW_PRIVATE_NETWORK_ENV] = previous
      }),
    )
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") })),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const sessions = yield* Session.Service
    const automations = yield* Automation.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          experimental: { full_codemode: true },
          permission: {
            execute: "allow",
            shell: "ask",
            webfetch: "ask",
            read: "ask",
            edit: "ask",
            external_directory: "ask",
            glob: "ask",
          },
        }),
      ),
    )
    yield* Effect.promise(() => Bun.write(path.join(directory, "fixture.txt"), "fixture contents"))
    const session = yield* sessions.create({ location: { directory } })
    const creating = yield* automations
      .create({
        name: "check capabilities",
        sessionID: session.id,
        trigger,
        action: {
          type: "code",
          args: server.url.href,
          code: `
              const file = Bun.file("fixture.txt")
              const files = await new Bun.Glob("*.txt").scan()
              await Bun.write("result.txt", await file.text())
              const shell = await tools.shell({ command: "echo automation-output", description: "Print a test line" })
              const text = await (await fetch(args)).text()
              return { state: { files, output: shell.output.trim(), exitCode: shell.exitCode, text }, done: true }
            `,
        },
      })
      .pipe(Effect.forkChild)
    const instances = yield* Instance.Service
    yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      for (const action of ["shell", "webfetch", "read", "external_directory", "edit"]) {
        const asks = yield* permission
          .forSession(session.id)
          .pipe(
            Effect.repeat({ until: (asks) => asks.length > 0, schedule: Schedule.spaced("10 millis") }),
            Effect.timeout("10 seconds"),
          )
        expect(asks).toMatchObject([
          { action, resources: expect.arrayContaining(["*"]), metadata: { unattended: true, tools: ["shell"] } },
        ])
        expect(asks[0]?.save).toBeUndefined()
        for (const ask of asks) yield* permission.reply({ requestID: ask.id, reply: "once" })
      }
    }).pipe(instances.provide(session))
    // An unexpected extra request would keep creation waiting for approval.
    const created = yield* Fiber.join(creating).pipe(Effect.timeout("10 seconds"))
    // Run now instead of waiting for the one-hour interval.
    const database = yield* Database.Service
    yield* database.db
      .update(AutomationTable)
      .set({ next_due_at: yield* Clock.currentTimeMillis })
      .where(eq(AutomationTable.id, created.id))
      .run()
    yield* automations.tick
    expect(yield* automations.get(created.id)).toMatchObject({
      status: "done",
      lastOutcome: "fired",
      state: { files: ["fixture.txt"], output: "automation-output", exitCode: 0, text: "ready" },
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, "result.txt")).text())).toBe("fixture contents")
  }),
)

it.live("overlapping runNow calls never share a run number (opencode#3042)", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() => Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ automations: true })))
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory },
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    })
    const automations = yield* Automation.Service
    const marker = path.join(directory, "runs.txt")
    const created = yield* automations.create({
      name: "concurrent manual runs",
      sessionID: session.id,
      trigger,
      action: { type: "shell", command: `echo run >> ${marker}; sleep 1; echo concurrent-output` },
    })

    // A second Run now is refused while the first is still launching, so the two can't claim the same number.
    const overlapping = yield* Effect.all(
      [Effect.exit(automations.runNow(created.id)), Effect.exit(automations.runNow(created.id))],
      { concurrency: 2 },
    )
    expect(overlapping.filter(Exit.isSuccess).map((exit) => exit.value.runCount)).toEqual([1])
    expect(overlapping.filter(Exit.isFailure).map((exit) => String(Cause.squash(exit.cause)))).toEqual([
      expect.stringContaining("The automation is already running"),
    ])

    // The number is reserved at launch, not at exit: a run started while that command still runs gets the next one.
    expect(yield* automations.runNow(created.id)).toMatchObject({ runCount: 2, running: true })

    const ran = yield* automations
      .get(created.id)
      .pipe(
        Effect.repeat({ until: (row) => row.running === undefined, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("10 seconds"),
      )
    expect(ran.runCount).toBe(2)
    const lines = yield* Effect.promise(() => Bun.file(marker).text())
    expect(lines.trim().split("\n")).toEqual(["run", "run"])
  }),
)

it.live("a manual run racing a due timer keeps both runs and the schedule advance (opencode#3042)", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() => Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ automations: true })))
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory },
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    })
    const automations = yield* Automation.Service
    const marker = path.join(directory, "runs.txt")
    const created = yield* automations.create({
      name: "manual versus timer",
      sessionID: session.id,
      trigger,
      action: { type: "shell", command: `echo run >> ${marker}; echo race-output` },
    })
    const database = yield* Database.Service
    const now = yield* Clock.currentTimeMillis
    yield* database.db.update(AutomationTable).set({ next_due_at: now }).where(eq(AutomationTable.id, created.id)).run()

    // The Run now starts first and has the automation, so this tick leaves the due slot alone.
    const [manual] = yield* Effect.all([automations.runNow(created.id), automations.tick], { concurrency: 2 })
    expect(manual.runCount).toBe(1)
    // The slot stays due, and the next tick runs it under the next number.
    yield* automations.tick

    const ran = yield* automations.get(created.id).pipe(
      Effect.repeat({
        until: (row) => row.runCount >= 2 && row.running === undefined,
        schedule: Schedule.spaced("10 millis"),
      }),
      Effect.timeout("10 seconds"),
    )
    expect(ran.runCount).toBe(2)
    expect((yield* Effect.promise(() => Bun.file(marker).text())).trim().split("\n")).toEqual(["run", "run"])
    // The timer's occurrence was not lost: the schedule moved past the slot that came due.
    // Compare epoch millis directly: DateTime.Utc's toString() is `DateTime.Utc(<iso>)`,
    // which Date.parse cannot read, so the old assertion failed with NaN for any value
    // (opencode#3069 — the first execution of this test found the defect in the test).
    expect(ran.nextDueAt).not.toBeUndefined()
    expect(DateTime.toEpochMillis(ran.nextDueAt!)).toBeGreaterThan(now)
  }),
)

noFullCodeModeIt.live("scheduled code enables full Code Mode file helpers with -full_codemode", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const automations = yield* Automation.Service
    const instances = yield* Instance.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          permission: {
            execute: "allow",
            read: "allow",
            external_directory: "allow",
          },
        }),
      ),
    )
    yield* Effect.promise(() => Bun.write(path.join(directory, "fixture.txt"), "fixture contents"))
    const session = yield* sessions.create({ location: { directory } })
    expect(yield* Flag.enabled("full_codemode").pipe(instances.provide(session))).toBe(false)
    const created = yield* automations.create({
      name: "check full codemode runtime",
      sessionID: session.id,
      trigger,
      action: {
        type: "code",
        code: `
          const fromBun = await Bun.file("fixture.txt").text()
          const fromFile = await file("fixture.txt").text()
          return { state: { fromBun, fromFile, hasAgent: typeof agent !== "undefined" }, done: true }
        `,
      },
    })
    const database = yield* Database.Service
    yield* database.db
      .update(AutomationTable)
      .set({ next_due_at: yield* Clock.currentTimeMillis })
      .where(eq(AutomationTable.id, created.id))
      .run()
    yield* automations.tick
    expect(yield* automations.get(created.id)).toMatchObject({
      status: "done",
      lastOutcome: "fired",
      state: { fromBun: "fixture contents", fromFile: "fixture contents", hasAgent: false },
    })
  }),
)
