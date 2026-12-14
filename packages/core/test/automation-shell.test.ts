import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { CodeModeNetwork } from "@opencode/core/codemode/network"
import { Automation } from "@opencode/core/automation"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance/service"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Plugin } from "@opencode/core/plugin/service"
import { AgentPlugin } from "@opencode/core/plugin/agent"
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
import { Clock, DateTime, Effect, Fiber, Layer, Schedule } from "effect"
import { rm } from "node:fs/promises"
import path from "node:path"
import { offlineModels } from "./fixture/models"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Automation.node, Bus.node, Database.node, Instance.node, Session.node]), [
    offlineModels,
    PersistentPty.node.replace(disabledPersistentPtyLayer),
    SessionExecution.node.replace(
      Layer.mock(SessionExecution.Service, { wake: () => Effect.die("Shell actions must not wake a session") }),
    ),
  ]),
)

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
              const file = Bun.file(path.resolve("fixture.txt"))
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

it.live("concurrent runNow calls reserve distinct run numbers before launching (opencode#3042)", () =>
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
      action: { type: "shell", command: `echo run >> ${marker}; echo concurrent-output` },
    })

    // Two overlapping manual runs: both must launch, and each must own a distinct run number, so the
    // persisted count rises by two instead of one run's accounting being silently discarded.
    yield* Effect.all([automations.runNow(created.id), automations.runNow(created.id)], { concurrency: 2 })

    const ran = yield* automations
      .get(created.id)
      .pipe(
        Effect.repeat({ until: (row) => row.lastOutput !== undefined, schedule: Schedule.spaced("10 millis") }),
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
    const created = yield* automations.create({
      name: "manual versus timer",
      sessionID: session.id,
      trigger,
      action: { type: "shell", command: "echo race-output" },
    })
    const database = yield* Database.Service
    const now = yield* Clock.currentTimeMillis
    yield* database.db.update(AutomationTable).set({ next_due_at: now }).where(eq(AutomationTable.id, created.id)).run()

    yield* Effect.all([automations.runNow(created.id), automations.tick], { concurrency: 2 })

    const ran = yield* automations
      .get(created.id)
      .pipe(
        Effect.repeat({ until: (row) => row.lastOutput !== undefined, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("10 seconds"),
      )
    expect(ran.runCount).toBe(2)
    // The timer's occurrence was not lost: the schedule moved past the slot that came due.
    // Compare epoch millis directly: DateTime.Utc's toString() is `DateTime.Utc(<iso>)`,
    // which Date.parse cannot read, so the old assertion failed with NaN for any value
    // (opencode#3069 — the first execution of this test found the defect in the test).
    expect(ran.nextDueAt).not.toBeUndefined()
    expect(DateTime.toEpochMillis(ran.nextDueAt!)).toBeGreaterThan(now)
  }),
)
