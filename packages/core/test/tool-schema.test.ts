import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import Ajv2020 from "ajv/dist/2020.js"
import { Effect, Schema, SchemaGetter } from "effect"
import { z } from "zod"
import { convertSchema } from "@opencode/ai/protocols/antigravity"
import { Automation } from "@opencode/core/automation"
import { ArtifactTools } from "@opencode/core/tool/plugin/artifact"
import { AutomationTools } from "@opencode/core/tool/plugin/automation"
import { CancelTool } from "@opencode/core/tool/plugin/cancel"
import { CdTool } from "@opencode/core/tool/plugin/cd"
import { ClassifyTool } from "@opencode/core/tool/plugin/classify"
import { CodeModeAgentsPlugin } from "@opencode/core/tool/plugin/codemode-agents"
import { CrossSessionTools } from "@opencode/core/tool/plugin/cross-session"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { GlobTool } from "@opencode/core/tool/plugin/glob"
import { GrepTool } from "@opencode/core/tool/plugin/grep"
import { HandoffTool } from "@opencode/core/tool/plugin/handoff"
import { ImageGenerateTool } from "@opencode/core/tool/plugin/image-generate"
import { MachineTools } from "@opencode/core/tool/plugin/machine"
import { McpEventTools } from "@opencode/core/tool/plugin/mcp-events"
import { McpResourceTools } from "@opencode/core/tool/plugin/mcp-resource"
import { McpxTool } from "@opencode/core/tool/plugin/mcpx"
import { MessagingTools } from "@opencode/core/tool/plugin/messaging"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { PlanInfoTool } from "@opencode/core/tool/plugin/plan-info"
import { PtyTool } from "@opencode/core/tool/plugin/pty"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import { RepoSearchTool } from "@opencode/core/tool/plugin/repo-search"
import { RouteAdjustTool } from "@opencode/core/tool/plugin/route-adjust"
import { RouteStatsTool } from "@opencode/core/tool/plugin/route-stats"
import { RouteUsageTool } from "@opencode/core/tool/plugin/route-usage"
import { SessionInterruptTool } from "@opencode/core/tool/plugin/session-interrupt"
import { SessionSearchTools } from "@opencode/core/tool/plugin/session-search"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { TodoTool } from "@opencode/core/tool/plugin/todo"
import { VideoGenerateTool } from "@opencode/core/tool/plugin/video-generate"
import { WebFetchTool } from "@opencode/core/tool/plugin/webfetch"
import { WebSearchTool } from "@opencode/core/tool/plugin/websearch"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Info } from "@opencode/schema/tool"
import { Tool } from "../src/tool"
import { decode, definition, execute } from "../src/tool/runtime"
import { noToolCalls } from "./lib/tool"

const builtinInputs: ReadonlyArray<{ name: string; input: Info["input"] }> = [
  { name: "edit", input: EditTool.Input },
  { name: "glob", input: GlobTool.Input },
  { name: "grep", input: GrepTool.Input },
  { name: "repo_search", input: RepoSearchTool.Input },
  { name: "opencode_list_mcp_resources", input: McpResourceTools.ListInput },
  { name: "opencode_read_mcp_resource", input: McpResourceTools.ReadInput },
  { name: "mcpx_exec", input: McpxTool.ExecInput },
  { name: "mcpx_discover", input: McpxTool.DiscoverInput },
  { name: "opencode_mcpx_observe", input: McpxTool.ObserveInput },
  { name: "mcpx_project", input: McpxTool.ProjectInput },
  { name: "mcpx_retract", input: McpxTool.RetractInput },
  { name: "comms_msg", input: MessagingTools.MsgInput },
  { name: "comms_topics", input: MessagingTools.TopicsInput },
  { name: "comms_sessions", input: MessagingTools.SessionsInput },
  { name: "opencode_session_rename", input: OpenCodeTools.RenameInput },
  { name: "opencode_session_move", input: OpenCodeTools.MoveInput },
  { name: "opencode_session_read", input: SessionSearchTools.ReadInput },
  { name: "opencode_session_search", input: SessionSearchTools.SearchInput },
  { name: "opencode_list_mcp_events", input: McpEventTools.ListInput },
  { name: "opencode_artifact_create", input: ArtifactTools.CreateToolInput },
  { name: "opencode_artifact_read", input: ArtifactTools.ReadToolInput },
  { name: "opencode_artifact_update", input: ArtifactTools.UpdateToolInput },
  { name: "opencode_artifact_delete", input: ArtifactTools.DeleteToolInput },
  { name: "automation_create", input: Automation.Request },
  { name: "automation_list", input: Schema.Struct({}) },
  { name: "automation_update", input: AutomationTools.UpdateInput },
  { name: "automation_pause", input: AutomationTools.IDInput },
  { name: "automation_resume", input: AutomationTools.IDInput },
  { name: "automation_delete", input: AutomationTools.IDInput },
  { name: "machine_list", input: Schema.Struct({}) },
  { name: "machine_copy", input: MachineTools.FileInput },
  { name: "machine_move", input: MachineTools.FileInput },
  { name: "machine_forward", input: MachineTools.ForwardInput },
  { name: "machine_unforward", input: MachineTools.UnforwardInput },
  { name: "cd", input: CdTool.Input },
  { name: ClassifyTool.name, input: ClassifyTool.Input },
  { name: HandoffTool.name, input: HandoffTool.Input },
  { name: "opencode_session_create", input: CrossSessionTools.CreateInput },
  { name: "opencode_session_prompt", input: CrossSessionTools.PromptInput },
  { name: CancelTool.name, input: CancelTool.Input },
  { name: "opencode_session_interrupt", input: SessionInterruptTool.Input },
  { name: CodeModeAgentsPlugin.OUTPUT_TOOL, input: { type: "object" } },
  { name: ImageGenerateTool.name, input: ImageGenerateTool.Input },
  { name: VideoGenerateTool.name, input: VideoGenerateTool.Input },
  { name: TodoTool.name, input: TodoTool.Input },
  { name: "opencode_session_switch_model", input: OpenCodeTools.SwitchModelInput },
  { name: "opencode_worktree_create", input: OpenCodeTools.WorktreeCreateInput },
  { name: "opencode_worktree_list", input: OpenCodeTools.WorktreeListInput },
  { name: "opencode_worktree_remove", input: OpenCodeTools.WorktreeRemoveInput },
  { name: "opencode_models", input: OpenCodeTools.ModelsInput },
  { name: "patch", input: PatchTool.Input },
  { name: PlanInfoTool.name, input: PlanInfoTool.Input },
  { name: RouteAdjustTool.name, input: RouteAdjustTool.Input },
  { name: RouteStatsTool.name, input: RouteStatsTool.Input },
  { name: RouteUsageTool.name, input: RouteUsageTool.Input },
  { name: "pty", input: PtyTool.Input },
  { name: "question", input: QuestionTool.Input },
  { name: "read", input: ReadTool.Input },
  { name: "shell", input: ShellTool.Input },
  { name: "skill", input: SkillTool.Input },
  { name: "subagent", input: SubagentTool.Input },
  { name: "webfetch", input: WebFetchTool.Input },
  { name: "websearch", input: WebSearchTool.Input },
  { name: "write", input: WriteTool.Input },
]

// Completeness guard for the hand-written inventory above (#1902). The set of
// registered built-in tool names is derived mechanically from the registration
// surfaces - the tool-plugin modules named by PluginInternal's imports, plus
// the editor-registered tools added by call sites in src/plugin and
// src/config/plugin (plan-info, model-routes) - so a tool registered without a
// meta-validated inventory entry (or an inventory entry for a tool that no
// longer exists) turns this suite red instead of escaping validation silently.
const srcDir = path.join(import.meta.dir, "../src")
const readSrc = (rel: string) => readFileSync(path.join(srcDir, rel), "utf8")
const toSrcRel = (fromRel: string, spec: string) =>
  path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec)).replace(/\.js$/, ".ts")

const discoveryError = (rel: string, detail: string): never => {
  throw new Error(`tool-schema discovery: ${rel}: ${detail}`)
}

const exportedToolName = (source: string) => source.match(/export const name = "([^"]+)"/)?.[1]

const importSpecs = (source: string): Map<string, string> =>
  new Map(
    [...source.matchAll(/import \{ ([^}]+) \} from "([^"]+)"/g)].flatMap((m) =>
      m[1]
        .split(",")
        .map((part) => part.trim().split(" as ").at(-1)!.trim())
        .filter(Boolean)
        .map((name) => [name, m[2]] as const),
    ),
  )

// Resolve a `name: IDENT` registration name. IDENT must be a module-local const
// holding a string literal, or a member of an imported namespace whose target
// module exports it as a string literal. Anything else is unrecognized.
const resolveIdentName = (rel: string, source: string, ident: string): string => {
  const decl = source.match(
    new RegExp(`(?:export\\s+)?const ${ident} = (?:"([^"]+)"|([A-Za-z_$][\\w$]*)\\.([A-Za-z_$][\\w$]*))`),
  )
  if (!decl) return discoveryError(rel, `registration name ${ident} is not a resolvable module-local const`)
  if (decl[1]) return decl[1]
  const spec = importSpecs(source).get(decl[2])
  if (!spec || !spec.startsWith("."))
    return discoveryError(rel, `registration name ${ident} resolves through ${decl[2]}, which has no relative import`)
  const target = readSrc(toSrcRel(rel, spec))
  const literal = target.match(new RegExp(`export const ${decl[3]} = "([^"]+)"`))?.[1]
  if (!literal)
    return discoveryError(
      rel,
      `registration name ${ident} -> ${decl[2]}.${decl[3]} is not a string-literal export of ${spec}`,
    )
  return literal
}

const registrationName = (rel: string, source: string, segment: string, own: string | undefined): string => {
  const literal = segment.match(/name:\s*"([^"]+)"/)?.[1]
  if (literal) return literal
  if (/(^|\n)\s*name,\s*\n/.test(segment)) {
    if (!own) return discoveryError(rel, "shorthand `name` registration in a module with no exported name")
    return own
  }
  const ident = segment.match(/name:\s*([A-Za-z_$][\w$]*)\s*,/)?.[1]
  if (ident) return resolveIdentName(rel, source, ident)
  return discoveryError(rel, `unrecognized registration name shape: ${segment.slice(0, 80)}`)
}

// The editor an add belongs to is the nearest preceding ctx.tool / ctx.command
// in the module: tool-editor adds must carry an input; command-editor adds are
// known non-tool registrations.
const editorKindBefore = (source: string, index: number): "tool" | "command" | undefined => {
  const before = source.slice(0, index)
  const tool = before.lastIndexOf("ctx.tool")
  const command = before.lastIndexOf("ctx.command")
  if (tool === -1 && command === -1) return undefined
  return command > tool ? "command" : "tool"
}

const namesFromSource = (rel: string, source: string): string[] => {
  const own = exportedToolName(source)
  const names: string[] = []
  for (const match of source.matchAll(/(?:editor|draft)\.add\(\{/g)) {
    const rest = source.slice(match.index + match[0].length)
    const end = rest.search(/\n\s*execute\s*[:(,]/)
    if (end === -1) return discoveryError(rel, "registration candidate with no recognizable execute")
    const segment = rest.slice(0, end)
    if (!/\binput\s*:/.test(segment)) {
      // A command registration (ctx.command) has no input; only tools do.
      if (editorKindBefore(source, match.index) === "command") continue
      return discoveryError(rel, "registration candidate with no input is not a known command registration")
    }
    const name = registrationName(rel, source, segment, own)
    const namespace = segment.match(/namespace:\s*"([^"]+)"/)?.[1]
    names.push(namespace ? `${namespace.replaceAll(".", "_")}_${name}` : name)
  }
  return names
}

const namesFromModule = (rel: string): string[] => namesFromSource(rel, readSrc(rel))

const registeredBuiltinToolNames = (): Set<string> => {
  const names = new Set<string>()
  const internalRel = "plugin/internal.ts"
  const internal = readSrc(internalRel)
  for (const match of internal.matchAll(/import \{ (\w+) \} from "([^"]*\/tool\/plugin\/[^"]+)"/g)) {
    namesFromModule(toSrcRel(internalRel, match[2])).forEach((name) => names.add(name))
  }
  for (const rel of ["plugin/plan-info.ts", "config/plugin/model-routes.ts"]) {
    const source = readSrc(rel)
    const imports = new Map([...source.matchAll(/import \{ (\w+) \} from "([^"]+)"/g)].map((m) => [m[1], m[2]]))
    for (const match of source.matchAll(/(\w+)\.add\(editor/g)) {
      const spec = imports.get(match[1])
      if (!spec) return discoveryError(rel, `${match[1]}.add(editor, ...) has no import to resolve`)
      if (!spec.includes("/tool/plugin/"))
        return discoveryError(rel, `${match[1]}.add(editor, ...) resolves to non-tool-plugin module ${spec}`)
      const name = exportedToolName(readSrc(toSrcRel(rel, spec)))
      if (!name) return discoveryError(rel, `${match[1]}.add(editor, ...) target ${spec} exports no tool name`)
      names.add(name)
    }
  }
  return names
}

test("built-in tool inventory is complete against the registration surfaces", () => {
  const registered = registeredBuiltinToolNames()
  const inventoried = new Set(builtinInputs.map((entry) => entry.name))
  expect([...registered].filter((name) => !inventoried.has(name)).sort()).toEqual([])
  expect([...inventoried].filter((name) => !registered.has(name)).sort()).toEqual([])
})

// Negative controls for the fail-closed discovery above (#3158): a registration
// shape the classifier cannot classify must fail this suite, never skip silently.
test("tool-schema discovery fails closed on unrecognized registration shapes", () => {
  const toolAdd = (lines: string[]) =>
    [
      'export const name = "demo"',
      "yield* ctx.tool.transform((editor) => {",
      "editor.add({",
      ...lines,
      "})",
      "})",
    ].join("\n")
  // A tool registration with no recognizable execute.
  expect(() =>
    namesFromSource("tool/plugin/x.ts", toolAdd(['name: "x",', 'description: "x",', "input: Input,"])),
  ).toThrow("tool-schema discovery")
  // A tool-editor registration with no input is not a known non-tool shape.
  expect(() =>
    namesFromSource("tool/plugin/x.ts", toolAdd(['name: "x",', 'description: "x",', "execute: () => {},"])),
  ).toThrow("tool-schema discovery")
  // A registration name that is neither a literal, the module shorthand, nor a
  // resolvable module-local const.
  expect(() =>
    namesFromSource(
      "tool/plugin/x.ts",
      toolAdd(["name: SOMEWHERE_ELSE,", 'description: "x",', "input: Input,", "execute: () => {},"]),
    ),
  ).toThrow("tool-schema discovery")
})

test("tool-schema discovery classifies command registrations and shorthand execute", () => {
  const command = [
    "yield* ctx.command.transform((editor) => {",
    "editor.add({",
    'name: "demo",',
    'description: "d",',
    "execute: (input) => {},",
    "})",
    "})",
  ].join("\n")
  expect(namesFromSource("tool/plugin/x.ts", command)).toEqual([])
  const shorthand = [
    'export const name = "demo"',
    "yield* ctx.tool.transform((editor) => {",
    "editor.add({",
    "name,",
    'description: "d",',
    "input: Input,",
    "execute,",
    "})",
    "})",
  ].join("\n")
  expect(namesFromSource("tool/plugin/x.ts", shorthand)).toEqual(["demo"])
})

const context = {
  sessionID: Session.ID.make("ses_tool_schema"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_tool_schema"),
  id: Tool.CallID.make("call_tool_schema"),
  progress: () => Effect.void,
  tool: noToolCalls,
} satisfies Tool.Context

test("tools are structural values", async () => {
  const config = {
    name: "foreign",
    description: "Foreign tool",
    input: Schema.Struct({ value: Schema.String }),
    output: Schema.Struct({ ok: Schema.Boolean }),
    execute: () => Effect.succeed({ output: { ok: true } }),
  }
  const tool: Info = config

  expect(definition(tool)).toEqual({
    type: "tool",
    name: "foreign",
    description: "Foreign tool",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
  })
})

test("Effect tool schemas use exact optional keys and flatten compatible constraints", () => {
  const tool: Info = {
    name: "constraints",
    description: "Constraints",
    input: Schema.Struct({
      offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      code: Schema.String.check(Schema.isPattern(/^a/u), Schema.isPattern(/z$/u)),
    }),
    execute: () => Effect.succeed({ content: "unused" }),
  }

  expect(definition(tool).inputSchema).toEqual({
    type: "object",
    properties: {
      offset: { type: "integer", minimum: 0 },
      code: { type: "string", pattern: "^a", allOf: [{ pattern: "z$" }] },
    },
    required: ["code"],
    additionalProperties: false,
  })
})

test.each([
  { name: "plain", input: Schema.Struct({}), metadata: {} },
  {
    name: "annotated",
    input: Schema.Struct({}).annotate({ identifier: "Empty Input", description: "No parameters" }),
    metadata: { description: "No parameters" },
  },
])("empty $name Effect input structs describe callable object parameters", async ({ input, metadata }) => {
  const tool: Info = {
    name: "empty",
    description: "Empty tool",
    input,
    output: input,
    execute: (value) => Effect.succeed({ output: value }),
  }
  expect(definition(tool).inputSchema).toEqual({
    ...metadata,
    type: "object",
    properties: {},
    additionalProperties: false,
  })
  expect(definition(tool).outputSchema).toEqual({ ...metadata, not: { type: "null" } })
  expect(await Effect.runPromise(execute(tool, {}, context))).toMatchObject({ output: {} })
})

test("empty input normalization preserves explicit Effect overrides and raw JSON schemas", () => {
  for (const override of [{ type: "object", additionalProperties: true }, { not: { type: "null" } }]) {
    const tool: Info = {
      name: "explicit",
      description: "Explicit schema tool",
      input: override,
      execute: () => Effect.succeed({ content: "unused" }),
    }
    expect(definition(tool).inputSchema).toEqual(override)
    const checked = Schema.Struct({}).check(Schema.makeFilter(() => true, { toJsonSchema: () => override }))
    expect(definition({ ...tool, output: checked }).outputSchema).toEqual(
      definition({ ...tool, input: checked }).inputSchema,
    )
  }
})

// Core projects empty Effect inputs the same way @opencode/ai does, and executes the decoded input.
test("Effect inputs project an empty input as an empty object", async () => {
  // Callers send `{}`; the handler receives a token.
  const defaulted = Schema.Struct({}).pipe(
    Schema.decodeTo(Schema.Struct({ token: Schema.String }), {
      decode: SchemaGetter.transform(() => ({ token: "default" })),
      encode: SchemaGetter.transform(() => ({})),
    }),
  )
  const checked = Schema.Struct({}).check(Schema.isMinProperties(1))
  const tool = (input: Schema.Codec<unknown, unknown>): Info => ({
    name: "delegated",
    description: "Delegated input",
    input,
    execute: (value) => Effect.succeed({ content: JSON.stringify(value) }),
  })

  expect(definition(tool(defaulted)).inputSchema).toEqual({
    type: "object",
    properties: {},
    additionalProperties: false,
  })
  expect(definition(tool(checked)).inputSchema).toEqual({ not: { type: "null" }, minProperties: 1 })
  expect(await Effect.runPromise(execute(tool(defaulted), {}, context))).toMatchObject({
    content: [{ type: "text", text: JSON.stringify({ token: "default" }) }],
  })
})

test("empty input normalization leaves nested empty structs unchanged", () => {
  const tool: Info = {
    name: "nested",
    description: "Nested empty struct",
    input: Schema.Struct({ value: Schema.Struct({}) }),
    execute: () => Effect.succeed({ content: "unused" }),
  }
  expect(definition(tool).inputSchema).toEqual({
    type: "object",
    properties: { value: { not: { type: "null" } } },
    required: ["value"],
    additionalProperties: false,
  })
})

// Strict providers such as LM Studio reject tool parameters without `properties`.
test("open Effect inputs without fields still describe properties", () => {
  const tool: Info = {
    name: "open",
    description: "Open input",
    // The browser plugin's `tabs.list` shape: no fields, and a rest record that rejects unknown keys.
    input: Schema.StructWithRest(Schema.Struct({}), [
      Schema.Record(
        Schema.String.check(Schema.makeFilter((key: string) => key.length > 0)),
        Schema.Unknown.check(Schema.makeFilter(() => "Not a parameter")),
      ),
    ]),
    execute: () => Effect.succeed({ content: "unused" }),
  }
  expect(definition(tool).inputSchema).toEqual({ type: "object", properties: {}, propertyNames: { type: "string" } })
})

test("record Effect inputs without key checks still describe properties", () => {
  const tool: Info = {
    name: "record",
    description: "Record input",
    input: Schema.Record(Schema.String, Schema.Unknown),
    execute: () => Effect.succeed({ content: "unused" }),
  }
  expect(definition(tool).inputSchema).toEqual({ type: "object", properties: {} })
})

test("Effect tool schemas inline named child schemas", () => {
  const Child = Schema.Struct({ value: Schema.String }).annotate({ identifier: "Child" })
  const tool: Info = {
    name: "references",
    description: "References",
    input: Schema.Struct({ child: Child.annotate({ description: "Child value" }) }),
    execute: () => Effect.succeed({ content: "unused" }),
  }

  expect(definition(tool).inputSchema).toEqual({
    type: "object",
    properties: {
      child: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
        description: "Child value",
      },
    },
    required: ["child"],
    additionalProperties: false,
  })
})

test("definitions keep their pinned serialization", () => {
  const Item = Schema.Struct({ id: Schema.String }).annotate({ identifier: "Item" })
  const tool: Info = {
    name: "pinned.tool",
    description: "Pinned",
    options: { namespace: "mcp.server" },
    input: Schema.Struct({
      offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      items: Schema.Array(Item),
    }),
    output: Schema.Struct({}).annotate({ description: "Nothing" }),
    execute: () => Effect.succeed({ content: "unused" }),
  }
  // Key order matters for provider prompt caches.
  const expected =
    '{"type":"tool","name":"mcp_server_pinned_tool","description":"Pinned","inputSchema":{"type":"object","properties":{"offset":{"type":"integer","minimum":0},"items":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}}},"required":["items"],"additionalProperties":false},"outputSchema":{"not":{"type":"null"},"description":"Nothing"}}'

  expect(JSON.stringify(definition(tool))).toBe(expected)
  expect(JSON.stringify(definition(tool))).toBe(expected)
  expect(JSON.stringify(definition({ ...tool }))).toBe(expected)
})

test.each(["café", "A/B~C% D#E"])("Effect tool schemas inline URI-encoded definition %s", (identifier) => {
  const child = Schema.Struct({ city: Schema.String }).annotate({ identifier })
  const tool: Info = {
    name: "encoded-reference",
    description: "Encoded reference",
    input: child,
    output: Schema.Struct({ result: child }),
    execute: () => Effect.succeed({ content: "unused" }),
  }
  const expected = {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
    additionalProperties: false,
  }
  expect(definition(tool).inputSchema).toEqual(expected)
  expect(definition(tool).outputSchema).toEqual({
    type: "object",
    properties: { result: expected },
    required: ["result"],
    additionalProperties: false,
  })
})

test("portable schemas validate and describe typed tools", async () => {
  const input = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => {
        if (typeof value !== "object" || value === null || !("count" in value) || typeof value.count !== "string")
          return { issues: [{ message: "count must be numeric" }] }
        const count = Number(value.count)
        return Number.isFinite(count) ? { value: { count } } : { issues: [{ message: "count must be numeric" }] }
      },
      jsonSchema: {
        input: () => ({ type: "object", properties: { count: { type: "string" } } }),
        output: () => ({ type: "object", properties: { count: { type: "number" } } }),
      },
    },
  }
  const output = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => ({ value: String(value) }),
      jsonSchema: {
        input: () => ({ type: "number" }),
        output: () => ({ type: "string" }),
      },
    },
  }
  const tool: Info = {
    name: "portable",
    description: "Portable tool",
    input,
    output,
    execute: ({ count }) => Effect.succeed({ output: count + 1 }),
  }

  expect(definition(tool)).toEqual({
    type: "tool",
    name: "portable",
    description: "Portable tool",
    inputSchema: { type: "object", properties: { count: { type: "string" } } },
    outputSchema: { type: "string" },
  })
  const result = await Effect.runPromise(execute(tool, { count: "41" }, context))
  expect(result.output).toBe("42")
})

test("Zod schemas validate, transform, and describe typed tools", async () => {
  const tool: Info = {
    name: "zod",
    description: "Zod tool",
    input: z.object({ count: z.string().transform(Number) }),
    output: z.object({ count: z.number() }),
    execute: ({ count }) => Effect.succeed({ output: { count: count + 1 } }),
  }

  expect(definition(tool)).toEqual({
    type: "tool",
    name: "zod",
    description: "Zod tool",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { count: { type: "string" } },
      required: ["count"],
    },
    outputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
      additionalProperties: false,
    },
  })
  expect(await Effect.runPromise(execute(tool, { count: "41" }, context))).toMatchObject({
    output: { count: 42 },
  })
  expect(await Effect.runPromise(Effect.flip(execute(tool, { count: 41 }, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "zod":\n- count: Invalid input: expected string, received number\n\nArguments provided:\n{\n  "count": 41\n}\n\nUpdate the arguments and call the tool again.',
    }),
  )
})

test("portable schema failures become tool failures", async () => {
  const input = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (_value: unknown) => ({
        issues: [
          { path: ["value"], message: "expected a string" },
          { path: [{ key: "nested" }, { key: "count" }], message: "expected a positive integer" },
        ],
      }),
      jsonSchema: {
        input: () => ({ type: "string" }),
        output: () => ({ type: "string" }),
      },
    },
  }

  const error = await Effect.runPromise(
    Effect.flip(
      execute(
        {
          name: "invalid",
          description: "Invalid",
          input,
          execute: () => Effect.succeed({ content: "unused" }),
        },
        1,
        context,
      ),
    ),
  )
  expect(error).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "invalid":\n- value: expected a string\n- nested.count: expected a positive integer\n\nArguments provided:\n1\n\nUpdate the arguments and call the tool again.',
    }),
  )
})

test("Effect schema failures use normalized input issues", async () => {
  const tool: Info = {
    name: "effect",
    description: "Effect tool",
    input: Schema.Struct({
      value: Schema.String,
      nested: Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
    }),
    execute: () => Effect.succeed({ content: "unused" }),
  }

  expect(await Effect.runPromise(Effect.flip(execute(tool, { value: 1, nested: { count: 0 } }, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "effect":\n- value: Expected string\n- nested.count: Expected a value greater than or equal to 1\n\nArguments provided:\n{\n  "value": 1,\n  "nested": {\n    "count": 0\n  }\n}\n\nUpdate the arguments and call the tool again.',
    }),
  )
})

test("input error prompts limit normalized issues", async () => {
  const input = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (_value: unknown) => ({
        issues: Array.from({ length: 6 }, (_, index) => ({ message: `issue ${index + 1}` })),
      }),
      jsonSchema: {
        input: () => ({}),
        output: () => ({}),
      },
    },
  }
  const tool: Info = {
    name: "limited",
    description: "Limited issues",
    input,
    execute: () => Effect.succeed({ content: "unused" }),
  }

  expect(await Effect.runPromise(Effect.flip(execute(tool, {}, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "limited":\n- root: issue 1\n- root: issue 2\n- root: issue 3\n- root: issue 4\n- root: issue 5\n- ...and 1 more issue\n\nArguments provided:\n{}\n\nUpdate the arguments and call the tool again.',
    }),
  )
})

test("raw JSON schemas validate and decode tool input", async () => {
  const input = {
    type: "object",
    properties: {
      value: { type: "string" },
      nested: {
        type: "object",
        properties: { count: { type: "integer", minimum: 1 } },
        required: ["count"],
        additionalProperties: false,
      },
    },
    required: ["value"],
    additionalProperties: false,
  }
  const tool: Info = {
    name: "raw",
    description: "Raw tool",
    input,
    execute: (input) => Effect.succeed({ content: JSON.stringify(input) }),
  }

  expect(definition(tool)).toEqual({
    type: "tool",
    name: "raw",
    description: "Raw tool",
    inputSchema: input,
  })
  expect(await Effect.runPromise(execute(tool, { value: "ok", extra: true }, context))).toEqual({
    output: undefined,
    content: [{ type: "text", text: '{"value":"ok"}' }],
  })
  expect(await Effect.runPromise(Effect.flip(execute(tool, { value: 1 }, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "raw":\n- value: Expected string\n\nArguments provided:\n{\n  "value": 1\n}\n\nUpdate the arguments and call the tool again.',
    }),
  )
  expect(await Effect.runPromise(Effect.flip(execute(tool, {}, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "raw":\n- value: Missing key\n\nArguments provided:\n{}\n\nUpdate the arguments and call the tool again.',
    }),
  )
  expect(await Effect.runPromise(Effect.flip(execute(tool, { value: "ok", nested: { count: 0 } }, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "raw":\n- nested.count: Expected a value greater than or equal to 1\n\nArguments provided:\n{\n  "value": "ok",\n  "nested": {\n    "count": 0\n  }\n}\n\nUpdate the arguments and call the tool again.',
    }),
  )
  expect(await Effect.runPromise(Effect.flip(execute(tool, { value: 1, nested: { count: 0 } }, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "raw":\n- value: Expected string\n- nested.count: Expected a value greater than or equal to 1\n\nArguments provided:\n{\n  "value": 1,\n  "nested": {\n    "count": 0\n  }\n}\n\nUpdate the arguments and call the tool again.',
    }),
  )
})

test("Code Mode input errors name the expected input", async () => {
  const tool: Info = {
    name: "closed",
    description: "Closed tool",
    input: Schema.Struct({ command: Schema.String, workdir: Schema.optionalKey(Schema.String) }),
    execute: (input) => Effect.succeed({ content: JSON.stringify(input) }),
  }
  const failure = (codemode: boolean) => Effect.runPromise(Effect.flip(decode(tool, { workdir: 1 }, codemode)))

  expect((await failure(true)).message).toContain("\n\nExpected input: { command: string; workdir?: string }\n\n")
  // A direct call's tool definition already shows the model the schema.
  expect((await failure(false)).message).not.toContain("Expected input:")
  // Unknown keys are still ignored, as in plain JavaScript.
  expect(await Effect.runPromise(decode(tool, { command: "ls", timeout: 5 }, true))).toEqual({ command: "ls" })
})

test("raw JSON schemas resolve draft-07 definitions", async () => {
  const tool: Info = {
    name: "draft-07",
    description: "Draft-07 tool",
    input: {
      type: "object",
      properties: { value: { $ref: "#/definitions/value" } },
      required: ["value"],
      definitions: { value: { type: "string" } },
    },
    execute: (input) => Effect.succeed({ content: JSON.stringify(input) }),
  }

  expect(await Effect.runPromise(execute(tool, { value: "ok" }, context))).toMatchObject({
    content: [{ type: "text", text: '{"value":"ok"}' }],
  })
  expect(await Effect.runPromise(Effect.flip(execute(tool, { value: 1 }, context)))).toEqual(
    new Tool.Error({
      message:
        'Invalid arguments for tool "draft-07":\n- value: Expected value\n\nArguments provided:\n{\n  "value": 1\n}\n\nUpdate the arguments and call the tool again.',
    }),
  )
})

test("raw JSON schemas pass input through when they cannot be imported", async () => {
  const tool: Info = {
    name: "invalid-schema",
    description: "Invalid schema tool",
    input: {
      type: "object",
      properties: { value: { $ref: "#/$defs/missing" } },
    },
    execute: (input) => Effect.succeed({ content: JSON.stringify(input) }),
  }

  expect(await Effect.runPromise(execute(tool, { value: 1, extra: true }, context))).toMatchObject({
    content: [{ type: "text", text: '{"value":1,"extra":true}' }],
  })
})

test("raw JSON schema validation does not keep the caller alive", async () => {
  // The session runner executes tools from Effect.fn closures over its Location's services. Building the codec must
  // not leave anything process-wide that reaches the caller's stack frames once the Location is gone.
  const call = async () => {
    const services = { name: "location services" }
    const tool: Info = {
      name: "raw-retention",
      description: "Raw retention tool",
      input: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      execute: () => Effect.succeed({ content: services.name }),
    }
    const run = Effect.fn("LocationCaller.run")(function* () {
      return yield* execute(tool, { value: "ok" }, context)
    })
    expect(await Effect.runPromise(run())).toMatchObject({ content: [{ type: "text", text: "location services" }] })
    return new WeakRef(services)
  }
  const services = await call()
  for (let attempt = 0; attempt < 50 && services.deref() !== undefined; attempt++) {
    Bun.gc(true)
    await Bun.sleep(10)
  }
  expect(services.deref()).toBeUndefined()
})

test("missing external input schemas fall back to an empty schema", () => {
  const tool = {
    name: "external",
    description: "External tool",
    input: undefined,
    execute: () => Effect.succeed({ content: "unused" }),
  } as unknown as Info

  expect(definition(tool)).toEqual({
    type: "tool",
    name: "external",
    description: "External tool",
    inputSchema: {},
  })
})

test("built-in tool input schemas satisfy the official draft 2020-12 meta-schema", () => {
  const validator = new Ajv2020({ allErrors: true, strict: false })

  for (const { name, input } of builtinInputs) {
    const schema = definition({
      name,
      description: name,
      input,
      execute: () => Effect.succeed({ content: "" }),
    }).inputSchema

    // Anthropic Messages sends this schema verbatim as input_schema. Antigravity
    // turns it into the provider's protobuf Schema, so that result is not itself
    // JSON Schema; still exercise the Anthropic-target conversion on each input.
    convertSchema(schema, true)
    expect(validator.validateSchema(schema), `${name}: ${validator.errorsText()}`).toBe(true)
  }
})
