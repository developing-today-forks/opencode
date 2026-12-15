export * as AutomationShell from "./shell.js"

import type { Automation } from "@opencode/schema/automation"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { ConfigAgentDocuments } from "../config/agent-documents.js"
import { ConfigAgentPlugin } from "../config/plugin/agent.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { Plugin } from "../plugin/service.js"
import { AgentPlugin } from "../plugin/agent.js"
import { PlanPlugin } from "../plugin/plan.js"
import type { SessionSchema } from "../session/schema.js"
import { Shell } from "../shell.js"
import { ShellPermissions } from "../shell/permissions.js"
import { ShellSelect } from "../shell/select.js"
import { type Invocation, matchesAuthor } from "./author.js"

export const authorize = Effect.fnUntraced(function* (
  owner: SessionSchema.Info,
  name: string,
  trigger: Automation.Trigger,
  action: Automation.ShellAction,
  home: string,
  invocation?: Invocation,
) {
  if (invocation) yield* Plugin.awaitActivation
  const agents = yield* Agent.Service
  const agent = yield* agents.select(owner.agent)
  // HTTP callers cannot wait for asynchronously activated plugins. Read the same ordered
  // agent documents as the config plugin instead of treating a cold registry as a deny.
  const configured = invocation
    ? undefined
    : yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const fs = yield* FSUtil.Service
        const documents = (yield* Effect.forEach(yield* config.entries(), (entry) =>
          ConfigAgentDocuments.expandEntry(fs, entry),
        )).flat()
        const selected = Agent.snapshot(
          [
            AgentPlugin.initialize,
            (editor) => PlanPlugin.initialize(editor, home),
            // Loaded plugin-only agents exist even without a config definition.
            // Seed defaults before replay: global rules and explicit removals apply.
            (editor) => {
              if (agent.info && !editor.get(agent.id)) editor.update(agent.id, () => {})
            },
            (editor) => ConfigAgentPlugin.apply(editor, documents, home),
          ],
          owner.agent,
        )
        if (!selected.info)
          return yield* Effect.fail(`Creating session's agent is not currently available: ${selected.id}`)
        return { id: selected.id, rules: selected.info.permissions }
      })
  if (invocation && !matchesAuthor(owner, agent.info, invocation))
    return yield* Effect.fail("Create the automation with the session's current agent")
  const select = yield* ShellSelect.Service
  const environment = yield* Environment.Service
  const access = yield* FileAccess.Service
  const permission = yield* Permission.Service
  const program = yield* select.resolve({ priority: "compat" })
  const target = yield* access
    .resolve({
      path: ".",
      base: { absolute: owner.location.directory, environment },
      kind: "directory",
    })
    .pipe(Effect.mapError((error) => error.message))
  const loadedPolicy = Permission.Policy.fromRules(agent.info?.permissions ?? [], owner.permissions ?? [])
  const configuredPolicy = configured
    ? Permission.Policy.fromRules(configured.rules, owner.permissions ?? [])
    : undefined
  // Opaque commands must see a deny from either policy. Scanner policy is consulted
  // only for this hasDeny check; every actual request is authorized against both below.
  const scannerPolicy =
    configuredPolicy && Permission.Policy.hasDeny(configuredPolicy, "shell") ? configuredPolicy : loadedPolicy
  const requests = yield* ShellPermissions.requests(access, {
    command: action.command,
    program,
    target,
    once: true,
    policy: Effect.succeed(scannerPolicy),
  }).pipe(Effect.mapError((error) => error.message))
  // No save patterns: approval applies only to the command stored in this automation.
  yield* Effect.forEach(
    requests,
    (request) =>
      Effect.gen(function* () {
        const input = {
          ...request,
          ...(invocation ?? { sessionID: owner.id, agent: agent.id }),
          metadata: { automation: name, trigger, unattended: true, command: action.command },
        }
        // A builtin can exist before the late config transform runs. Neither its
        // default allow nor a reconstructed allow may override the other policy's deny.
        if (agent.info || !configured) yield* permission.assert(input)
        if (configured)
          yield* permission
            .assert({ ...input, agent: configured.id })
            .pipe(Effect.provideService(Permission.ConfiguredRules, configured.rules))
      }),
    { discard: true },
  )
})

// Approved once at creation (see authorize); runs intentionally don't recheck permissions. Pause or delete to stop future runs.
export const start = Effect.fnUntraced(function* (
  owner: SessionSchema.Info,
  action: Automation.ShellAction,
  directory: string,
) {
  yield* Plugin.awaitActivation
  const shell = yield* Shell.Service
  const select = yield* ShellSelect.Service
  const program = yield* select.resolve({ priority: "compat" })
  const info = yield* shell.create(
    { command: action.command, cwd: directory, shell: program, metadata: { sessionID: owner.id }, origin: "agent" },
    (input) =>
      Effect.sync(() => {
        // Hooks can set the environment, but the stored command and its working directory are fixed.
        input.command = action.command
        input.cwd = directory
        input.shell = program
        input.timeout = 0
      }),
  )
  return shell.result(info).pipe(Effect.onInterrupt(() => shell.stop(info.id, "killed").pipe(Effect.ignore)))
})
