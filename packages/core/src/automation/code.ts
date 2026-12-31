export * as AutomationCode from "./code.js"

import { CodeMode } from "@opencode/codemode"
import { Automation } from "@opencode/schema/automation"
import { Effect, Option, Result, Schema } from "effect"
import { Agent } from "../agent.js"
import { CodeModeTool } from "../codemode/tool.js"
import { Config } from "../config.js"
import { ConfigAgentDocuments } from "../config/agent-documents.js"
import { ConfigAgentPlugin } from "../config/plugin/agent.js"
import { Permission } from "../permission.js"
import { AgentPlugin } from "../plugin/agent.js"
import { PlanPlugin } from "../plugin/plan.js"
import { Plugin } from "../plugin/service.js"
import { FSUtil } from "@opencode/util/fs-util"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { Tool } from "../tool.js"
import { McpTool } from "../tool/mcp.js"

import { type Invocation, matchesAuthor } from "./author.js"
import type { AutomationEvent } from "./event.js"

const MAX_OUTPUT_BYTES = 32 * 1024
const CODE_LIMITS: CodeMode.ExecutionLimits = { maxOutputBytes: MAX_OUTPUT_BYTES }
const VALUE_TRUNCATED = `exceeds the ${MAX_OUTPUT_BYTES}-byte output limit; return a smaller value]`

export function boundedOutput(text: string) {
  if (Buffer.byteLength(text) <= MAX_OUTPUT_BYTES) return text
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(MAX_OUTPUT_BYTES - Buffer.byteLength("…")))
  return text.slice(0, read) + "…"
}

/** Keep the delivery visible first, including when the logs use the entire byte budget. */
export function handoffOutput(delivery: string, logs?: string) {
  return boundedOutput(logs === undefined ? delivery : `${delivery}\n${logs}`)
}

/** Tools that must not receive an unattended grant from an automation. */
const FORBIDDEN_TOOLS = new Set([
  "automation.create",
  "automation.update",
  "automation.pause",
  "automation.resume",
  "automation.delete",
  "opencode.session.move",
])

export interface RunInput {
  readonly automationID: Automation.ID
  readonly messageID: SessionMessage.ID
  readonly state: Schema.Json
  readonly now: number
  readonly runs: number
  /** The automation's `timeout`, a duration. No limit when unset. */
  readonly timeout?: string
  readonly event?: ReturnType<typeof AutomationEvent.input>
}

export type Outcome =
  | (Automation.CodeResult & { readonly ok: true; readonly output?: string })
  | {
      readonly ok: false
      readonly error: string
      readonly output?: string
      /** A tool the program names is missing from the catalog right now, so the run is skipped. */
      readonly unavailable?: boolean
    }

type ProgramScan = { readonly tools: ReadonlyArray<string>; readonly actions: ReadonlySet<string> }

// Script text is immutable. Only cache the static scan, never tool registrations or permission decisions.
const scans = new Map<string, Result.Result<ProgramScan, string>>()

function scan(code: string) {
  const cached = scans.get(code)
  if (cached) return cached
  const scanned = scanProgram(code)
  if (scans.size === 16) for (const oldest of scans.keys().take(1)) scans.delete(oldest)
  scans.set(code, scanned)
  return scanned
}

// Prepared as `Tool.check` prepares it when the program runs, so authorization at creation and every run see the same
// program whatever the flags.
function scanProgram(code: string): Result.Result<ProgramScan, string> {
  const prepared = CodeModeTool.prepare(code)
  if (!prepared.ok) return Result.fail(prepared.error.message)
  const scanned = CodeMode.scanProgram(prepared.script.ast, ["fetch", "Bun"], ["slice"])
  if (Result.isFailure(scanned)) return Result.fail(scanned.failure.message)
  const forbidden = scanned.success.tools.find((path) => FORBIDDEN_TOOLS.has(path))
  if (forbidden !== undefined) return Result.fail(`Tool ${forbidden} cannot be used inside an automation`)
  return Result.succeed({ tools: scanned.success.tools, actions: extensionActions(scanned.success) })
}

/**
 * Runs in the creating Session's Location while the user is present: asks once for tool and extension permissions (and for
 * `execute` if none of those needed approval), without saving, so every run can be allowed unattended.
 */
export const authorize = Effect.fnUntraced(function* (
  session: SessionSchema.Info,
  name: string,
  trigger: Automation.Trigger,
  action: Automation.CodeAction,
  home: string,
  invocation?: Invocation,
) {
  const scanned = yield* Effect.fromResult(scan(action.code))
  // Only a tool invocation waits for plugin activation (#3189). A stateless HTTP
  // request must settle without hanging on cold plugin registration, so the HTTP
  // path below resolves the agent's configured policy from the same ordered agent
  // documents the config plugin replays (the design PR #3187 gave Shell), resolves
  // capabilities against the tools registered so far (an unregistered tool is
  // still an unknown-capability error, never an implicit allow), and enforces
  // configured denies through `Permission.ConfiguredRules`.
  if (invocation) yield* Plugin.awaitActivation
  const permission = yield* Permission.Service
  const agents = yield* Agent.Service
  const agent = yield* agents.select(session.agent)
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
          session.agent,
        )
        if (!selected.info)
          return yield* Effect.fail(`Creating session's agent is not currently available: ${selected.id}`)
        return { id: selected.id, rules: selected.info.permissions }
      })
  if (invocation && !matchesAuthor(session, agent.info, invocation))
    return yield* Effect.fail("Use the session's current agent for the automation")
  // Capability resolution on the HTTP path starts from the catalog registered
  // so far. If a named tool is missing, registration may simply still be in
  // flight (the normal case: internal plugins activate in milliseconds), so
  // allow one bounded wait for activation and re-resolve; a registration that
  // is genuinely stuck surfaces as the same unknown-capability error after the
  // bound instead of hanging the request, and a tool that is still unknown
  // afterwards is never implicitly allowed.
  const resolvedCapabilities = yield* Effect.gen(function* () {
    const first = yield* Effect.result(resolveCapabilities(scanned, invocation !== undefined))
    if (Result.isSuccess(first) || invocation !== undefined || scanned.tools.length === 0) return first
    yield* Plugin.awaitActivation.pipe(Effect.timeoutOption(10_000), Effect.ignore)
    return yield* Effect.result(resolveCapabilities(scanned, false))
  })
  const actions = (yield* resolvedCapabilities.pipe(
    Effect.fromResult,
    Effect.mapError(({ path }) => `Unknown Code Mode tool: ${path}`),
  )).actions
  // Creation-time approval only grants the catch-all `*`; `run` restates scoped rules after it, so scoped `ask` rules
  // (such as default `read: *.env`) stay denied unattended at runtime. Prompting for them upfront would ask for an
  // approval that is discarded and fail stateless HTTP/Desktop creation with 403.
  const request = (item: string) => ({
    action: item,
    resources: ["*"],
    ...(invocation ?? { sessionID: session.id, agent: agent.id }),
  })
  // Every permission question is put to both policies, mirroring Shell: a builtin
  // can exist before the late config transform runs, so neither policy's deny may
  // be overridden by the other's allow. The loaded check is skipped only when the
  // registry is cold and a configured snapshot stands in for it.
  const both = <A, E, R>(
    run: (
      input: ReturnType<typeof request> & { metadata?: { readonly [x: string]: unknown } },
    ) => Effect.Effect<A, E, R>,
    item: string,
    metadata?: { automation: string; trigger: Automation.Trigger; unattended: boolean; code: string; tools: string[] },
  ) =>
    Effect.gen(function* () {
      const input = { ...request(item), ...(metadata ? { metadata } : {}) }
      let result: A | undefined
      if (agent.info || !configured) result = yield* run(input)
      if (configured)
        result = yield* run({ ...input, agent: configured.id }).pipe(
          Effect.provideService(Permission.ConfiguredRules, configured.rules),
        )
      return result
    })
  const all = ["execute", ...actions]
  // `resources` holds wildcard rule patterns (not concrete file paths), so keep them verbatim without path aliases.
  const patternOptions = { aliases: {} }
  // Fail fast on any explicit deny before asking the user to approve earlier tools.
  yield* Effect.forEach(all, (item) => both((input) => permission.assertNotDenied(input, patternOptions), item), {
    discard: true,
  })
  // A capability's approval also covers running the program; otherwise ask to run `execute` itself.
  const allowed = yield* Effect.forEach(actions, (item) =>
    Effect.gen(function* () {
      const loaded = agent.info || !configured ? yield* permission.allows(request(item), patternOptions) : true
      const conf = configured
        ? yield* permission
            .allows({ ...request(item), agent: configured.id }, patternOptions)
            .pipe(Effect.provideService(Permission.ConfiguredRules, configured.rules))
        : true
      return loaded && conf
    }),
  )
  yield* Effect.forEach(
    allowed.every(Boolean) ? all : actions,
    (item) =>
      both((input) => permission.assert(input, patternOptions), item, {
        automation: name,
        trigger,
        unattended: true,
        code: action.code,
        tools: [...scanned.tools],
      }),
    { discard: true },
  )
})

const bunFileReadMembers = new Set([
  "name",
  "type",
  "size",
  "lastModified",
  "text",
  "json",
  "bytes",
  "arrayBuffer",
  "exists",
  "stat",
])

const resolveCapabilities = Effect.fnUntraced(function* (scanned: ProgramScan, flushMcp = true) {
  const tools = yield* Tool.Service
  const actions = new Set<string>()
  if (scanned.tools.length > 0) {
    const mcp = yield* McpTool.Service
    // The HTTP creation path passes `flushMcp: false` (#3189): flushing waits on
    // MCP startup, which is the same cold-registration wait the request must not
    // perform. It resolves against the catalog registered so far instead.
    if (flushMcp) yield* mcp.flush
    const selected = yield* tools.codeModeTools(scanned.tools)
    for (const path of scanned.tools) {
      const tool = selected.get(path)
      if (!tool) return yield* Effect.fail({ path })
      actions.add(tool.options?.permission ?? tool.id)
    }
  }
  for (const action of scanned.actions) actions.add(action)
  return { tools, actions: [...actions] }
})

function extensionActions(scanned: Result.Result.Success<ReturnType<typeof CodeMode.scanProgram>>) {
  const actions = new Set<string>()
  if (scanned.globals.has("fetch")) actions.add("webfetch")
  // Code automations always enable the full Code Mode runtime, so approve referenced file access up front.
  const bun = scanned.globals.get("Bun") ?? []
  if (scanned.modules.has("bun") || bun.some((use) => use.member === undefined)) {
    actions.add("read")
    actions.add("edit")
    actions.add("external_directory")
  }
  for (const use of bun) {
    if (use.member === "file" || use.member === "Glob") actions.add("read")
    if (
      use.member === "write" ||
      (use.member === "file" &&
        Iterator.from(use.resultMembers).some((member) => !bunFileReadMembers.has(member ?? "")))
    )
      actions.add("edit")
    if (use.member === "file" || use.member === "Glob" || use.member === "write") actions.add("external_directory")
  }
  return actions
}

/**
 * Runs the program once under the permissions authorized at creation. A timeout, if set, covers the program only, not plugin
 * activation or connecting MCP servers.
 */
export const run = Effect.fnUntraced(function* (
  session: SessionSchema.Info,
  action: Automation.CodeAction,
  input: RunInput,
) {
  yield* Plugin.awaitActivation
  const permission = yield* Permission.Service
  const agents = yield* Agent.Service
  const agent = yield* agents.select(session.agent)
  if (!agent.info) return { ok: false as const, error: `Agent not found: ${agent.id}` }

  const scanned = scan(action.code)
  if (Result.isFailure(scanned)) return { ok: false as const, error: scanned.failure }

  const resolved = yield* Effect.result(resolveCapabilities(scanned.success))
  if (Result.isFailure(resolved))
    return { ok: false as const, error: `${resolved.failure.path} unavailable`, unavailable: true }

  const actions = ["execute", ...resolved.success.actions]
  const policy = Permission.Policy.fromRules(agent.info.permissions, session.permissions ?? [])
  // Unattended rules come after the configured ones and the last match wins, so restate every scoped rule after the
  // grant: the approval stands in for the catch-all `*` only, and a scoped `ask` is denied unattended.
  const unattended: Permission.Ruleset = actions.flatMap((item) => [
    { action: item, resource: "*", effect: "allow" as const },
    ...Permission.Policy.scopedRules(policy, item),
  ])

  // A deny added to config after creation still wins.
  const notDenied = yield* Effect.forEach(
    actions,
    (item) =>
      permission.assertNotDenied(
        { action: item, resources: ["*"], sessionID: session.id, agent: agent.id },
        { aliases: {} },
      ),
    { discard: true },
  ).pipe(Effect.provideService(Permission.Unattended, unattended), Effect.result)
  if (Result.isFailure(notDenied)) return { ok: false as const, error: notDenied.failure.message }

  const bindings = {
    state: input.state,
    now: input.now,
    runs: input.runs,
    args: action.args ?? null,
    ...(input.event && { event: input.event }),
  }
  const timeout = input.timeout
  const limit = timeout === undefined ? Option.none() : Automation.durationMillis(timeout)
  const executed = yield* resolved.success.tools
    .check({
      code: action.code,
      mode: { full: true, agents: false },
      tools: scanned.success.tools,
      bindings: { ...bindings, input: bindings },
      policy,
      limits: CODE_LIMITS,
      services: yield* CodeModeTool.services,
      context: {
        sessionID: session.id,
        agent: agent.id,
        messageID: input.messageID,
        progress: () => Effect.void,
        automation: { id: input.automationID },
      },
    })
    .pipe(Effect.provideService(Permission.Unattended, unattended), (program) =>
      Option.isSome(limit) ? Effect.timeoutOption(program, limit.value) : Effect.asSome(program),
    )
  if (Option.isNone(executed)) return { ok: false as const, error: `Timed out after ${timeout}` }
  const result = executed.value

  const output = result.logs?.length ? boundedOutput(result.logs.join("\n")) : undefined
  if (!result.ok) return { ok: false as const, error: result.error.message, output }
  // Logs can be cut too, so only a value replaced by Code Mode's truncation notice means the result was lost.
  if (result.truncated && typeof result.value === "string" && result.value.endsWith(VALUE_TRUNCATED)) {
    return {
      ok: false as const,
      error: `The automation's return value exceeded the ${MAX_OUTPUT_BYTES}-byte output limit; return a smaller value`,
      output,
    }
  }
  const decoded = Automation.decodeCodeResult(result.value)
  if (Result.isFailure(decoded)) {
    return {
      ok: false as const,
      error: `An automation must return nothing or { state?, done?, send? }: ${decoded.failure}`,
      output,
    }
  }
  return { ok: true as const, ...decoded.success, output }
})
