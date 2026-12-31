export * as ConfigAgentPlugin from "./agent.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Document, Entry } from "@opencode/schema/config"
import { Effect } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { ConfigAgentDocuments } from "../agent-documents.js"
import { ConfigEntryObserver } from "./entry-observer.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Permission } from "../../permission.js"
import type { FileAccess } from "../../file-access.js"
import type { ReadTool } from "../../tool/plugin/read.js"
import type { EditTool } from "../../tool/plugin/edit.js"

type PathAction = FileAccess.ExternalDirectoryAuthorization["action"] | typeof ReadTool.name | typeof EditTool.name

export const Plugin = define({
  id: "opencode.config.agent",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const loadEntry = (entry: Entry) => ConfigAgentDocuments.expandEntry(fs, entry)
    const load = Effect.fn("ConfigAgentPlugin.load")(function* () {
      return yield* Effect.forEach(yield* config.entries(), loadEntry).pipe(Effect.map((documents) => documents.flat()))
    })
    const loaded = yield* ConfigEntryObserver.observeSources({
      config,
      event: ctx.event,
      directories: ConfigAgentDocuments.sourceDirectories,
      load,
      reload: ctx.agent.reload(),
      sections: ["agents", "permissions", "default_agent"],
    })
    yield* ctx.agent.transform((editor) => apply(editor, loaded.documents, global.home))
  }),
})

/** Replay config exactly, including removal and fresh defaults after recreation. */
export function apply(editor: Agent.Editor, documents: readonly Document[], home: string) {
  const permissions = expandPermissions(
    documents.flatMap((document) => document.info.permissions ?? []),
    home,
  )
  const configuredDefault = Config.latest(documents, "default_agent")
  if (configuredDefault !== undefined) editor.default(Agent.ID.make(configuredDefault))
  for (const current of editor.list()) {
    editor.update(current.id, (agent) => agent.permissions.push(...permissions))
  }

  const disabled = new Map<Agent.ID, boolean>()
  for (const document of documents) {
    for (const [id, item] of Object.entries(document.info.agents ?? {})) {
      const agentID = Agent.ID.make(id)
      if (item.disabled !== undefined) disabled.set(agentID, item.disabled)

      const exists = editor.get(agentID) !== undefined
      editor.update(agentID, (agent) => {
        if (!exists) agent.permissions.push(...permissions)
        if (item.model !== undefined)
          agent.model = {
            id: item.model.model,
            providerID: item.model.providerID,
            ...(item.model.variant === undefined ? {} : { variant: item.model.variant }),
          }
        if (item.models !== undefined) agent.models = [...item.models]
        if (item.excluded_models !== undefined) agent.excludedModels = [...item.excluded_models]
        if (item.subagent_models !== undefined) agent.subagentModels = [...item.subagent_models]
        if (item.subagent_excluded_models !== undefined)
          agent.subagentExcludedModels = [...item.subagent_excluded_models]
        if (item.max_depth !== undefined) agent.maxDepth = item.max_depth
        if (item.request !== undefined) {
          Object.assign(agent.request.headers, item.request.headers ?? {})
          Object.assign(agent.request.body, item.request.body ?? {})
        }
        if (item.system !== undefined) agent.system = item.system
        if (item.description !== undefined) agent.description = item.description
        if (item.mode !== undefined) agent.mode = item.mode
        if (item.hidden !== undefined) agent.hidden = item.hidden
        if (item.color !== undefined) agent.color = item.color
        if (item.steps !== undefined) agent.steps = item.steps
        if (item.permissions !== undefined) {
          agent.permissions.push(...expandPermissions(item.permissions, home))
        }
      })
    }
  }
  // Definitions still merge while disabled so a later layer can re-enable them without losing their fields.
  for (const [agentID, isDisabled] of disabled) {
    if (isDisabled) editor.remove(agentID)
  }
}

export function expandPermissions(rules: Permission.Ruleset, home: string): Permission.Ruleset {
  // Expand only resources tools resolve as filesystem paths. Bash resources are raw shell text:
  // rewriting `$HOME/private/**` would miss `$HOME/private/key`, and safe expansion needs shell-aware parsing.
  return rules.map((rule) =>
    isPathAction(rule.action) ? { ...rule, resource: expandHome(rule.resource, home) } : rule,
  )
}

function isPathAction(action: string): action is PathAction {
  return (Permission.pathActions satisfies readonly PathAction[]).some((item) => item === action)
}

function expandHome(resource: string, home: string) {
  if (resource === "$HOME") return home
  if (resource.startsWith("$HOME/") || resource.startsWith("$HOME\\"))
    return FSUtil.expandHome(`~/${resource.slice(6)}`, home)
  return FSUtil.expandHome(resource, home)
}
