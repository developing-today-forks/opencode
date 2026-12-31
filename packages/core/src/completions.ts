export * as Completions from "./completions.js"

/**
 * OpenAI chat-completions wire translation for the completions door
 * (#1405). Pure functions between the caller's wire format and the
 * internal LLM shapes; the server handler (packages/server/src/handlers/completions.ts)
 * owns effects and HTTP. Lives in core, next to the Generate service it
 * feeds, because the LLM shapes are core-layer types. Unsupported wire features fail loudly at parse time
 * (a 400 the caller can see) instead of being silently dropped.
 */
import {
  Media,
  MediaPart,
  Message,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  type ContentPart,
  type GenerationOptionsFields,
  type StreamEvent,
  type TextResponse,
  type ToolChoice,
  type ToolDefinition,
  type ToolEntryInput,
  type Usage,
} from "@opencode/ai/effect"
import type { CompletionInput } from "./generate.js"
import { Model } from "./model.js"
import { randomBytes } from "node:crypto"

export const completionId = () => `chatcmpl-${randomBytes(12).toString("hex")}`

export const DONE_FRAME = "data: [DONE]\n\n"

export interface ParsedChatRequest {
  readonly modelLabel: string
  readonly stream: boolean
  readonly input: CompletionInput
}

export type ParseResult =
  | { readonly ok: true; readonly value: ParsedChatRequest }
  | { readonly ok: false; readonly error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const textOf = (content: unknown): string | null => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return null
    parts.push(part.text)
  }
  return parts.join("")
}

const parseModel = (raw: unknown): { ref: Model.Ref; label: string } | string => {
  const label = typeof raw === "string" && raw ? raw : "workhorse"
  try {
    return { ref: Model.Ref.parse(label.includes("/") ? label : `opencode-route/${label}`), label }
  } catch {
    return `invalid model reference: ${label}`
  }
}

const parseTools = (raw: unknown): ReadonlyArray<ToolEntryInput> | string => {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return "tools must be an array"
  const tools: ToolDefinition.Input[] = []
  for (const tool of raw) {
    if (
      !isRecord(tool) ||
      tool.type !== "function" ||
      !isRecord(tool.function) ||
      typeof tool.function.name !== "string"
    )
      return "only function tools are supported by this door"
    const parameters = tool.function.parameters
    tools.push({
      name: tool.function.name,
      description: typeof tool.function.description === "string" ? tool.function.description : "",
      inputSchema: isRecord(parameters) ? parameters : { type: "object", properties: {} },
    })
  }
  return tools
}

const isToolChoiceMode = (value: string): value is ToolChoice.Mode =>
  value === "auto" || value === "none" || value === "required"

const parseToolChoice = (
  raw: unknown,
): { readonly choice: ToolChoice.Input | undefined } | { readonly error: string } => {
  if (raw === undefined) return { choice: undefined }
  if (typeof raw === "string") return isToolChoiceMode(raw) ? { choice: raw } : { error: "unsupported tool_choice" }
  if (isRecord(raw) && raw.type === "function" && isRecord(raw.function) && typeof raw.function.name === "string")
    return { choice: { type: "tool", name: raw.function.name } }
  return { error: "unsupported tool_choice" }
}

const parseGeneration = (body: Record<string, unknown>): GenerationOptionsFields => {
  const max = typeof body.max_tokens === "number" ? body.max_tokens : body.max_completion_tokens
  const stop =
    typeof body.stop === "string"
      ? [body.stop]
      : Array.isArray(body.stop) && body.stop.every((s) => typeof s === "string")
        ? body.stop
        : undefined
  return {
    ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === "number" ? { topP: body.top_p } : {}),
    ...(typeof body.top_k === "number" ? { topK: body.top_k } : {}),
    ...(typeof body.frequency_penalty === "number" ? { frequencyPenalty: body.frequency_penalty } : {}),
    ...(typeof body.presence_penalty === "number" ? { presencePenalty: body.presence_penalty } : {}),
    ...(typeof body.seed === "number" ? { seed: body.seed } : {}),
    ...(typeof max === "number" ? { maxTokens: max } : {}),
    ...(stop ? { stop } : {}),
  }
}

export const parseChatRequest = (body: unknown): ParseResult => {
  if (!isRecord(body)) return { ok: false, error: "request body must be a JSON object" }
  if (!Array.isArray(body.messages)) return { ok: false, error: "messages must be an array" }
  const model = parseModel(body.model)
  if (typeof model === "string") return { ok: false, error: model }
  const tools = parseTools(body.tools)
  if (typeof tools === "string") return { ok: false, error: tools }
  const toolChoice = parseToolChoice(body.tool_choice)
  if ("error" in toolChoice) return { ok: false, error: toolChoice.error }
  // Structured output cannot be carried into translated generation (the
  // canonical request has no response-format field), so reject it loudly —
  // the same policy the Responses door applies to `text.format` — instead
  // of silently dropping the caller's constraint on translated paths.
  if (body.response_format !== undefined && body.response_format !== null) {
    if (!isRecord(body.response_format) || typeof body.response_format.type !== "string")
      return { ok: false, error: "unsupported response_format" }
    if (
      body.response_format.type === "json_schema" ||
      body.response_format.type === "json_object" ||
      "json_schema" in body.response_format
    )
      return { ok: false, error: "structured output formats are not supported by this door" }
    if (body.response_format.type !== "text") return { ok: false, error: "unsupported response_format" }
  }

  const system: string[] = []
  const messages: Array<Message | Message.Input> = []
  const toolNames = new Map<string, string>()
  for (const entry of body.messages) {
    if (!isRecord(entry) || typeof entry.role !== "string")
      return { ok: false, error: "each message must be an object with a role" }
    if (entry.role === "system") {
      const text = textOf(entry.content)
      if (text === null) return { ok: false, error: "system messages must carry text content" }
      system.push(text)
      continue
    }
    if (entry.role === "user") {
      const text = textOf(entry.content)
      if (text === null) return { ok: false, error: "only text user content is supported by this door" }
      messages.push(Message.user(text))
      continue
    }
    if (entry.role === "assistant") {
      const parts: ContentPart[] = []
      const text = entry.content === null || entry.content === undefined ? "" : textOf(entry.content)
      if (text === null) return { ok: false, error: "only text assistant content is supported by this door" }
      if (text) parts.push(TextPart.make(text))
      if (entry.tool_calls !== undefined) {
        if (!Array.isArray(entry.tool_calls)) return { ok: false, error: "tool_calls must be an array" }
        for (const call of entry.tool_calls) {
          if (
            !isRecord(call) ||
            typeof call.id !== "string" ||
            !isRecord(call.function) ||
            typeof call.function.name !== "string"
          )
            return { ok: false, error: "assistant tool_calls must be function calls with an id and a name" }
          let input: unknown = {}
          if (typeof call.function.arguments === "string" && call.function.arguments) {
            try {
              input = JSON.parse(call.function.arguments)
            } catch {
              return { ok: false, error: `tool call ${call.id} arguments are not valid JSON` }
            }
          } else if (call.function.arguments !== undefined && typeof call.function.arguments !== "string") {
            input = call.function.arguments
          }
          toolNames.set(call.id, call.function.name)
          parts.push(ToolCallPart.make({ id: call.id, name: call.function.name, input }))
        }
      }
      messages.push(Message.assistant(parts as Message.AssistantContentInput))
      continue
    }
    if (entry.role === "tool") {
      if (typeof entry.tool_call_id !== "string") return { ok: false, error: "tool messages must carry tool_call_id" }
      const text = textOf(entry.content)
      if (text === null) return { ok: false, error: "tool messages must carry text content" }
      messages.push(
        Message.tool(
          ToolResultPart.make({
            id: entry.tool_call_id,
            name: toolNames.get(entry.tool_call_id) ?? "tool",
            result: text,
            resultType: "text",
          }),
        ),
      )
      continue
    }
    return { ok: false, error: `unsupported message role: ${entry.role}` }
  }

  return {
    ok: true,
    value: {
      modelLabel: model.label,
      stream: body.stream === true,
      input: {
        model: model.ref,
        system: system.length ? system.join("\n") : undefined,
        messages,
        tools: tools.length ? tools : undefined,
        toolChoice: toolChoice.choice,
        generation: parseGeneration(body),
      },
    },
  }
}

// ------------------------------------------------------------ responses

export const usageBody = (usage: Usage | undefined) => {
  if (!usage) return undefined
  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: usage.totalTokens ?? input + output,
    ...(usage.reasoningTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
    ...(usage.cacheReadInputTokens !== undefined
      ? { prompt_tokens_details: { cached_tokens: usage.cacheReadInputTokens } }
      : {}),
  }
}

const finishReason = (normalized: string, hasToolCalls: boolean): string => {
  if (hasToolCalls && normalized !== "length" && normalized !== "content-filter") return "tool_calls"
  switch (normalized) {
    case "length":
      return "length"
    case "content-filter":
      return "content_filter"
    case "tool-calls":
      return "tool_calls"
    default:
      return "stop"
  }
}

export const completionBody = (args: {
  readonly id: string
  readonly created: number
  readonly model: string
  readonly response: TextResponse
}) => {
  const toolCalls = Message.toolCalls(args.response.message)
  const text = Message.text(args.response.message)
  return {
    id: args.id,
    object: "chat.completion",
    created: args.created,
    model: args.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length && !text ? null : text,
          ...(toolCalls.length
            ? {
                tool_calls: toolCalls.map((call) => ({
                  id: String(call.id),
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
                })),
              }
            : {}),
        },
        finish_reason: finishReason(args.response.finish.reason, toolCalls.length > 0),
      },
    ],
    ...(args.response.usage ? { usage: usageBody(args.response.usage) } : {}),
  }
}

/**
 * The /v1/models list. The route entries are supplied by the caller
 * (the server handler), derived from the Location's configured
 * model_routes — the same route definitions the resolver serves, as
 * they appear in the catalog under the opencode-route provider —
 * never a hardcoded list here (#1413, design §2): a configured,
 * resolvable route is advertised (persona routes included), and a
 * route that is not configured is not, so enumerating callers (e.g.
 * the OpenClaw heartbeat lifeline probe) discover exactly the routes
 * they can actually use. The entry shape is unchanged: the bare route
 * id with owned_by "opencode-route"; callers address the same route
 * as `opencode-route/<route-id>` (see modelBody).
 */
export const modelsBody = (routes: readonly string[]) => ({
  object: "list",
  data: [
    ...routes.map((id) => ({ id, object: "model", created: 0, owned_by: "opencode-route" })),
    // The systemone family's Clef models (#1410): the door's static
    // floor, advertised so a caller browsing /v1/models finds the
    // models POST /v1/systemone serves. The door additionally serves
    // the live catalog subset (e.g. @cf/cloudflare/clef-omni); those
    // resolve through modelBody's provider/model pass-through and the
    // systemone grammar check, not this static list.
    { id: "@cf/cloudflare/clef", object: "model", created: 0, owned_by: "cloudflare-workers-ai" },
    { id: "@cf/cloudflare/clef-flash", object: "model", created: 0, owned_by: "cloudflare-workers-ai" },
  ],
})

/**
 * One model by the id a caller names, in the same shape as a modelsBody
 * entry, or undefined when the door does not serve that id. Route models
 * are the configured set the caller supplies (the same set modelsBody
 * advertises, so the list and the single-model lookup always agree):
 * they answer to both the bare id the list carries (`workhorse`) and
 * the prefixed ref callers use as a completion model
 * (`opencode-route/workhorse`, answered with that id). Any other
 * `provider/model` ref is a concrete catalog model: the door serves
 * those by pass-through (parseChatRequest accepts any such ref and
 * resolution happens at completion time), so the entry is echoed with
 * the provider as owner. Bare names that are not configured routes and
 * malformed refs are unknown.
 */
export const modelBody = (id: string, routes: readonly string[]) => {
  const listed = modelsBody(routes).data.find((model) => model.id === id)
  if (listed) return listed
  if (id.startsWith("opencode-route/")) {
    const route = id.slice("opencode-route/".length)
    const entry = modelsBody(routes).data.find((model) => model.id === route)
    return entry ? { ...entry, id } : undefined
  }
  const slash = id.indexOf("/")
  if (slash > 0 && slash < id.length - 1) return { id, object: "model", created: 0, owned_by: id.slice(0, slash) }
  return undefined
}

export const errorBody = (message: string, type: string, code?: string) => ({
  error: { message, type, ...(code ? { code } : {}) },
})

export const errorFrame = (message: string, type = "server_error") =>
  `data: ${JSON.stringify(errorBody(message, type))}\n\n`

/**
 * Stateful OpenAI SSE translator: internal LLM events in, `data:` frames
 * out. The finish event produces the terminal chunk (finish_reason plus
 * usage when the provider reported it); the handler appends [DONE].
 */
export class ChatStreamTranslator {
  private started = false
  private hasToolCalls = false
  private readonly toolIndex = new Map<string, number>()

  constructor(private readonly meta: { readonly id: string; readonly created: number; readonly model: string }) {}

  private chunk(delta: Record<string, unknown>, finish: string | null = null, usage?: Usage): string {
    const first = !this.started
    this.started = true
    return `data: ${JSON.stringify({
      id: this.meta.id,
      object: "chat.completion.chunk",
      created: this.meta.created,
      model: this.meta.model,
      choices: [
        {
          index: 0,
          delta: first ? { role: "assistant", ...delta } : delta,
          finish_reason: finish,
        },
      ],
      ...(usage ? { usage: usageBody(usage) } : {}),
    })}\n\n`
  }

  private toolSlot(id: string): number {
    const existing = this.toolIndex.get(id)
    if (existing !== undefined) return existing
    const next = this.toolIndex.size
    this.toolIndex.set(id, next)
    return next
  }

  push(event: StreamEvent): string[] {
    switch (event.type) {
      case "text-delta":
        return [this.chunk({ content: event.text })]
      case "reasoning-delta":
        return [this.chunk({ reasoning_content: event.text })]
      case "tool-input-start": {
        this.hasToolCalls = true
        const index = this.toolSlot(String(event.id))
        return [
          this.chunk({
            tool_calls: [
              { index, id: String(event.id), type: "function", function: { name: event.name, arguments: "" } },
            ],
          }),
        ]
      }
      case "tool-input-delta": {
        const index = this.toolSlot(String(event.id))
        return [this.chunk({ tool_calls: [{ index, function: { arguments: event.text } }] })]
      }
      case "tool-call": {
        this.hasToolCalls = true
        if (this.toolIndex.has(String(event.id))) return []
        const index = this.toolSlot(String(event.id))
        return [
          this.chunk({
            tool_calls: [
              {
                index,
                id: String(event.id),
                type: "function",
                function: { name: event.name, arguments: JSON.stringify(event.input ?? {}) },
              },
            ],
          }),
        ]
      }
      case "finish":
        return [this.chunk({}, finishReason(event.reason, this.hasToolCalls), event.usage)]
      default:
        return []
    }
  }
}

// ------------------------------------------------------------ responses door
//
// The same universal door in the Responses dialect (#1146): every model
// the completions endpoint serves — route names and direct catalog
// provider/model refs alike — is addressable here too. The dialect is
// translated to and from the same internal shapes; nothing is excluded
// because conversion is needed. Reasoning items in the input
// (provider-internal echoes) are accepted and skipped.
//
// Chaining (#1149, design §4): the call itself stays stateless and no
// session is created, but every response is persisted in the façade's
// private item store (`openai_facade_response`), so a caller can chain
// with `previous_response_id` and send only the new input. The parse
// below therefore keeps the request's normalized items next to the
// translated input: the handler prepends the referenced row's stored
// cumulative items via `chainResponsesInput` and persists the new
// turn's cumulative snapshot. A `function_call_output` with no matching
// `function_call` in the effective history is a loud 400, never a
// silent drop.

export const responseId = () => `resp_${randomBytes(12).toString("hex")}`

export interface ParsedResponsesRequest {
  readonly modelLabel: string
  /** The requested model ref as `provider/model`, before variant remapping. */
  readonly modelRef: string
  readonly stream: boolean
  readonly previousResponseId?: string
  readonly instructions?: string
  /** This turn's normalized input items, in Responses wire shape. */
  readonly items: ReadonlyArray<Record<string, unknown>>
  readonly input: CompletionInput
}

export type ParseResponsesResult =
  | { readonly ok: true; readonly value: ParsedResponsesRequest }
  | { readonly ok: false; readonly error: string }

const responsesTextOf = (content: unknown): string | null => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) return null
    if (
      (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
    )
      parts.push(part.text)
    else return null
  }
  return parts.join("")
}

/**
 * One raw input item, normalized to the Responses wire shape the item
 * store persists: message items carry their text as a single
 * input_text/output_text part, function_call arguments stay the caller's
 * JSON string, function_call_output is flattened to its text. Returns
 * the item, null for an accepted-and-skipped item (reasoning echoes),
 * or an error string.
 */
const normalizeResponsesItem = (item: unknown): Record<string, unknown> | null | string => {
  if (!isRecord(item)) return "each input item must be an object"
  if (item.type === "reasoning") return null
  if (item.type === "function_call") {
    if (typeof item.call_id !== "string" || typeof item.name !== "string")
      return "function_call items must carry call_id and name"
    if (typeof item.arguments === "string" && item.arguments) {
      try {
        JSON.parse(item.arguments)
      } catch {
        return `function_call ${item.call_id} arguments are not valid JSON`
      }
    } else if (item.arguments !== undefined && typeof item.arguments !== "string") {
      return `function_call ${item.call_id} arguments must be a JSON string`
    }
    return {
      type: "function_call",
      call_id: item.call_id,
      name: item.name,
      arguments: typeof item.arguments === "string" && item.arguments ? item.arguments : "{}",
    }
  }
  if (item.type === "function_call_output") {
    if (typeof item.call_id !== "string") return "function_call_output items must carry call_id"
    const text = typeof item.output === "string" ? item.output : responsesTextOf(item.output)
    if (text === null) return "function_call_output must carry text output"
    return { type: "function_call_output", call_id: item.call_id, output: text }
  }
  if (item.type === "message" || item.type === undefined || typeof item.role === "string") {
    if (typeof item.role !== "string") return "message items must carry a role"
    const text = responsesTextOf(item.content)
    if (text === null) {
      if (item.role === "system" || item.role === "developer") return "system messages must carry text content"
      if (item.role === "user") return "only text user content is supported by this door"
      if (item.role === "assistant") return "only text assistant content is supported by this door"
      return `unsupported message role: ${item.role}`
    }
    return {
      type: "message",
      role: item.role,
      content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text }],
    }
  }
  return `unsupported input item type: ${String(item.type)}`
}

/** Normalized items for a whole `input` field: a bare string is one user message item. */
const normalizeResponsesItems = (input: unknown): Array<Record<string, unknown>> | string => {
  if (input === undefined) return []
  if (typeof input === "string")
    return [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }]
  if (!Array.isArray(input)) return "input must be a string or an array of items"
  const items: Array<Record<string, unknown>> = []
  for (const raw of input) {
    const item = normalizeResponsesItem(raw)
    if (typeof item === "string") return item
    if (item) items.push(item)
  }
  return items
}

/**
 * The call_id of the first `function_call_output` with no matching
 * `function_call` in the item list, or undefined when every output is
 * matched. Matching is by call_id across the whole effective history —
 * for a chained request that is the stored items plus the new items.
 */
export const unmatchedFunctionCallOutput = (items: ReadonlyArray<Record<string, unknown>>): string | undefined => {
  const calls = new Set<string>()
  for (const item of items)
    if (item.type === "function_call" && typeof item.call_id === "string") calls.add(item.call_id)
  for (const item of items)
    if (item.type === "function_call_output" && typeof item.call_id === "string" && !calls.has(item.call_id))
      return item.call_id
  return undefined
}

/** Normalized items → the internal system/messages shapes, in item order. */
const responsesItemsToMessages = (
  items: ReadonlyArray<Record<string, unknown>>,
): { system: string[]; messages: Array<Message | Message.Input> } | string => {
  const system: string[] = []
  const messages: Array<Message | Message.Input> = []
  const toolNames = new Map<string, string>()
  for (const item of items) {
    // Reasoning items are provider-internal echoes (and, since #1442, part
    // of a streamed response's stored output): accepted and skipped, as in
    // normalizeResponsesItem, never rendered as messages.
    if (item.type === "reasoning") continue
    if (item.type === "function_call") {
      if (typeof item.call_id !== "string" || typeof item.name !== "string")
        return "function_call items must carry call_id and name"
      let input: unknown = {}
      if (typeof item.arguments === "string" && item.arguments) {
        try {
          input = JSON.parse(item.arguments)
        } catch {
          return `function_call ${item.call_id} arguments are not valid JSON`
        }
      }
      toolNames.set(item.call_id, item.name)
      messages.push(Message.assistant([ToolCallPart.make({ id: item.call_id, name: item.name, input })]))
      continue
    }
    if (item.type === "function_call_output") {
      if (typeof item.call_id !== "string") return "function_call_output items must carry call_id"
      const text = typeof item.output === "string" ? item.output : responsesTextOf(item.output)
      if (text === null) return "function_call_output must carry text output"
      messages.push(
        Message.tool(
          ToolResultPart.make({
            id: item.call_id,
            name: toolNames.get(item.call_id) ?? "tool",
            result: text,
            resultType: "text",
          }),
        ),
      )
      continue
    }
    if (item.type === "message") {
      const text = responsesTextOf(item.content)
      if (item.role === "system" || item.role === "developer") {
        if (text === null) return "system messages must carry text content"
        system.push(text)
        continue
      }
      if (item.role === "user") {
        if (text === null) return "only text user content is supported by this door"
        messages.push(Message.user(text))
        continue
      }
      if (item.role === "assistant") {
        if (text === null) return "only text assistant content is supported by this door"
        if (text) messages.push(Message.assistant(text))
        continue
      }
      return `unsupported message role: ${String(item.role)}`
    }
    return `unsupported input item type: ${String(item.type)}`
  }
  return { system, messages }
}

export const parseResponsesRequest = (body: unknown): ParseResponsesResult => {
  if (!isRecord(body)) return { ok: false, error: "request body must be a JSON object" }
  if (
    body.previous_response_id !== undefined &&
    (typeof body.previous_response_id !== "string" || !body.previous_response_id)
  )
    return { ok: false, error: "previous_response_id must be a non-empty string" }
  const previousResponseId = typeof body.previous_response_id === "string" ? body.previous_response_id : undefined
  const model = parseModel(body.model)
  if (typeof model === "string") return { ok: false, error: model }

  const tools: ToolDefinition.Input[] = []
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return { ok: false, error: "tools must be an array" }
    for (const tool of body.tools) {
      if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string")
        return { ok: false, error: "only function tools are supported by this door" }
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} },
      })
    }
  }
  let toolChoice: ToolChoice.Input | undefined
  if (typeof body.tool_choice === "string") {
    if (!isToolChoiceMode(body.tool_choice)) return { ok: false, error: "unsupported tool_choice" }
    toolChoice = body.tool_choice
  } else if (
    isRecord(body.tool_choice) &&
    body.tool_choice.type === "function" &&
    typeof body.tool_choice.name === "string"
  )
    toolChoice = { type: "tool", name: body.tool_choice.name }
  else if (body.tool_choice !== undefined) return { ok: false, error: "unsupported tool_choice" }
  if (isRecord(body.text) && isRecord(body.text.format) && body.text.format.type === "json_schema")
    return { ok: false, error: "structured output formats are not supported by this door" }

  const instructions = typeof body.instructions === "string" && body.instructions ? body.instructions : undefined
  const items = normalizeResponsesItems(body.input)
  if (typeof items === "string") return { ok: false, error: items }
  // Without a chain, the effective history is this request's items alone,
  // so an unmatched output can be rejected here. With a chain, the match
  // may live in the stored items: `chainResponsesInput` re-checks against
  // the combined history.
  if (!previousResponseId) {
    const unmatched = unmatchedFunctionCallOutput(items)
    if (unmatched) return { ok: false, error: `function_call_output ${unmatched} has no matching function_call` }
  }
  const converted = responsesItemsToMessages(items)
  if (typeof converted === "string") return { ok: false, error: converted }
  const system = [...(instructions ? [instructions] : []), ...converted.system]

  // Responses carries reasoning effort on the request; the fork carries
  // it as the model variant. Apply it when the ref has no variant yet.
  let ref = model.ref
  if (isRecord(body.reasoning) && typeof body.reasoning.effort === "string" && body.reasoning.effort && !ref.variant)
    ref = { ...ref, variant: body.reasoning.effort as typeof ref.variant }

  const max = typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined
  return {
    ok: true,
    value: {
      modelLabel: model.label,
      modelRef: `${String(model.ref.providerID)}/${String(model.ref.id)}`,
      stream: body.stream === true,
      ...(previousResponseId ? { previousResponseId } : {}),
      ...(instructions ? { instructions } : {}),
      items,
      input: {
        model: ref,
        system: system.length ? system.join("\n") : undefined,
        messages: converted.messages,
        tools: tools.length ? tools : undefined,
        toolChoice,
        generation: {
          ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
          ...(typeof body.top_p === "number" ? { topP: body.top_p } : {}),
          ...(max !== undefined ? { maxTokens: max } : {}),
        },
      },
    },
  }
}

/**
 * The effective input for a chained request: the referenced response's
 * stored cumulative items followed by this turn's new items, converted
 * as one history (so a new `function_call_output` matches a stored
 * `function_call` by call_id, name included). The request's own model,
 * tools and generation options are kept; `instructions` stay per-request
 * and lead the system text, as in an unchained parse.
 */
export const chainResponsesInput = (
  parsed: ParsedResponsesRequest,
  storedItems: ReadonlyArray<Record<string, unknown>>,
): { readonly ok: true; readonly input: CompletionInput } | { readonly ok: false; readonly error: string } => {
  const combined = [...storedItems, ...parsed.items]
  const unmatched = unmatchedFunctionCallOutput(combined)
  if (unmatched) return { ok: false, error: `function_call_output ${unmatched} has no matching function_call` }
  const converted = responsesItemsToMessages(combined)
  if (typeof converted === "string") return { ok: false, error: converted }
  const system = [...(parsed.instructions ? [parsed.instructions] : []), ...converted.system]
  return {
    ok: true,
    input: {
      ...parsed.input,
      system: system.length ? system.join("\n") : undefined,
      messages: converted.messages,
    },
  }
}

export const responsesUsageBody = (usage: Usage | undefined) => {
  if (!usage) return undefined
  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: usage.totalTokens ?? input + output,
    ...(usage.reasoningTokens !== undefined
      ? { output_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
    ...(usage.cacheReadInputTokens !== undefined
      ? { input_tokens_details: { cached_tokens: usage.cacheReadInputTokens } }
      : {}),
  }
}

export const responsesBody = (args: {
  readonly id: string
  readonly created: number
  readonly model: string
  readonly response: TextResponse
  readonly previousResponseId?: string
}) => {
  const output: Array<Record<string, unknown>> = []
  const reasoning = Message.reasoning(args.response.message)
  if (reasoning)
    output.push({
      type: "reasoning",
      id: `rs_${args.id}`,
      status: "completed",
      summary: [{ type: "summary_text", text: reasoning }],
    })
  const text = Message.text(args.response.message)
  if (text)
    output.push({
      type: "message",
      id: `msg_${args.id}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    })
  for (const call of Message.toolCalls(args.response.message))
    output.push({
      type: "function_call",
      id: `fc_${String(call.id)}`,
      call_id: String(call.id),
      name: call.name,
      arguments: JSON.stringify(call.input ?? {}),
      status: "completed",
    })
  return {
    id: args.id,
    object: "response",
    created_at: args.created,
    model: args.model,
    status: "completed",
    ...(args.previousResponseId ? { previous_response_id: args.previousResponseId } : {}),
    output,
    ...(args.response.usage ? { usage: responsesUsageBody(args.response.usage) } : {}),
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
  }
}

const responsesFrame = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

interface ResponsesToolSlot {
  readonly callId: string
  readonly index: number
  readonly name: string
  args: string
  argsDone: boolean
  done: boolean
}

/**
 * Stateful Responses SSE translator: internal LLM events in, typed
 * Responses frames out, following the design spec section 5 grammar
 * (#1146 spec, #1442): `response.created` -> `response.in_progress` ->
 * per output item `response.output_item.added`, the content deltas
 * (`response.output_text.delta` /
 * `response.reasoning_summary_text.delta` /
 * `response.function_call_arguments.delta` as applicable), the matching
 * `*.done` events and `response.output_item.done` -> finally
 * `response.completed` carrying the full response object — the
 * accumulated output items (the same items `outputItems()` reports for
 * the #1149 item store) and usage. Every event carries a monotonic
 * `sequence_number`, starting at 0 for `response.created`. The
 * Responses dialect has no [DONE] sentinel — the stream simply ends
 * after `response.completed`.
 *
 * Fidelity rules (spec section 5): reasoning surfaces as a reasoning
 * item, never flattened into visible text; tool calls surface as
 * function_call items with arguments assembled from the provider
 * deltas, never executed; a provider failure terminates the stream
 * with `response.failed`, never a clean completion over partial
 * output.
 *
 * Aggregation: as in `responsesBody`, all text fragments form ONE
 * message item and all reasoning fragments ONE reasoning item (their
 * authoritative per-fragment `*-end` texts replace that fragment's
 * accumulated deltas), while each tool call is its own item. Text and
 * reasoning items are therefore closed (their `*.done` /
 * `response.output_item.done` frames) at the finish event, in
 * output_index order; a tool item is closed at its `tool-input-end` /
 * `tool-call`, or at finish when the provider sent neither.
 */
export class ResponsesStreamTranslator {
  failed = false
  /** True once the finish event arrived: the response completed and can be persisted for chaining. */
  completed = false
  /** Usage from the finish event, when the provider reported it. */
  usage: Usage | undefined
  private seq = 0
  private nextIndex = 0
  private textStarted = false
  private textIndex = 0
  private textDone = false
  private readonly textFragments = new Map<string, string>()
  private readonly textOrder: string[] = []
  private reasoningStarted = false
  private reasoningIndex = 0
  private reasoningDone = false
  private readonly reasoningFragments = new Map<string, string>()
  private readonly reasoningOrder: string[] = []
  private readonly toolSlots = new Map<string, ResponsesToolSlot>()

  constructor(
    private readonly meta: {
      readonly id: string
      readonly created: number
      readonly model: string
      readonly previousResponseId?: string
    },
  ) {}

  private frame(type: string, data: Record<string, unknown>): string {
    return responsesFrame(type, { sequence_number: this.seq++, ...data })
  }

  private base(status: string) {
    return {
      id: this.meta.id,
      object: "response",
      created_at: this.meta.created,
      model: this.meta.model,
      status,
      ...(this.meta.previousResponseId ? { previous_response_id: this.meta.previousResponseId } : {}),
      output: [],
    }
  }

  private static appendFragment(map: Map<string, string>, order: string[], id: string, text: string) {
    if (!map.has(id)) order.push(id)
    map.set(id, (map.get(id) ?? "") + text)
  }

  private static setFragment(map: Map<string, string>, order: string[], id: string, text: string) {
    if (!map.has(id)) order.push(id)
    map.set(id, text)
  }

  private static fragmentText(map: Map<string, string>, order: string[]): string {
    return order.map((id) => map.get(id) ?? "").join("")
  }

  private get text(): string {
    return ResponsesStreamTranslator.fragmentText(this.textFragments, this.textOrder)
  }

  private get reasoning(): string {
    return ResponsesStreamTranslator.fragmentText(this.reasoningFragments, this.reasoningOrder)
  }

  private messageItem(status: "in_progress" | "completed"): Record<string, unknown> {
    return {
      type: "message",
      id: `msg_${this.meta.id}`,
      role: "assistant",
      status,
      content: [{ type: "output_text", text: status === "completed" ? this.text : "", annotations: [] }],
    }
  }

  private reasoningItem(status: "in_progress" | "completed"): Record<string, unknown> {
    return {
      type: "reasoning",
      id: `rs_${this.meta.id}`,
      status,
      summary: status === "completed" && this.reasoning ? [{ type: "summary_text", text: this.reasoning }] : [],
    }
  }

  private functionCallItem(slot: ResponsesToolSlot, status: "in_progress" | "completed"): Record<string, unknown> {
    return {
      type: "function_call",
      id: `fc_${slot.callId}`,
      call_id: slot.callId,
      name: slot.name,
      arguments: status === "completed" ? slot.args || "{}" : "",
      status,
    }
  }

  /**
   * The completed response's output items, in the same wire shape
   * `responsesBody` renders for a non-streamed response — what the item
   * store persists so a streamed response can be chained from (#1149),
   * and exactly what the `response.completed` event carries (#1442).
   */
  outputItems(): Array<Record<string, unknown>> {
    const items: Array<{ index: number; item: Record<string, unknown> }> = []
    if (this.reasoningStarted) items.push({ index: this.reasoningIndex, item: this.reasoningItem("completed") })
    if (this.textStarted) items.push({ index: this.textIndex, item: this.messageItem("completed") })
    for (const slot of this.toolSlots.values())
      items.push({ index: slot.index, item: this.functionCallItem(slot, "completed") })
    return items.sort((a, b) => a.index - b.index).map((entry) => entry.item)
  }

  start(): string {
    return (
      this.frame("response.created", { response: this.base("in_progress") }) +
      this.frame("response.in_progress", { response: this.base("in_progress") })
    )
  }

  /** The terminal failure frame (spec section 5): sequence-numbered like every other event. */
  failureFrame(message: string, code?: string): string {
    this.failed = true
    return this.frame("response.failed", {
      response: { ...this.base("failed"), error: { message, ...(code ? { code } : {}) } },
    })
  }

  private ensureTextItem(): string[] {
    if (this.textStarted) return []
    this.textStarted = true
    this.textIndex = this.nextIndex++
    return [
      this.frame("response.output_item.added", {
        output_index: this.textIndex,
        item: this.messageItem("in_progress"),
      }),
    ]
  }

  private ensureReasoningItem(): string[] {
    if (this.reasoningStarted) return []
    this.reasoningStarted = true
    this.reasoningIndex = this.nextIndex++
    return [
      this.frame("response.output_item.added", {
        output_index: this.reasoningIndex,
        item: this.reasoningItem("in_progress"),
      }),
    ]
  }

  private closeTextItem(): string[] {
    if (!this.textStarted || this.textDone) return []
    this.textDone = true
    return [
      this.frame("response.output_text.done", {
        item_id: `msg_${this.meta.id}`,
        output_index: this.textIndex,
        content_index: 0,
        text: this.text,
      }),
      this.frame("response.output_item.done", {
        output_index: this.textIndex,
        item: this.messageItem("completed"),
      }),
    ]
  }

  private closeReasoningItem(): string[] {
    if (!this.reasoningStarted || this.reasoningDone) return []
    this.reasoningDone = true
    return [
      this.frame("response.reasoning_summary_text.done", {
        item_id: `rs_${this.meta.id}`,
        output_index: this.reasoningIndex,
        summary_index: 0,
        text: this.reasoning,
      }),
      this.frame("response.output_item.done", {
        output_index: this.reasoningIndex,
        item: this.reasoningItem("completed"),
      }),
    ]
  }

  private closeToolItem(slot: ResponsesToolSlot): string[] {
    if (slot.done) return []
    slot.done = true
    const frames: string[] = []
    if (!slot.argsDone) {
      slot.argsDone = true
      frames.push(
        this.frame("response.function_call_arguments.done", {
          item_id: `fc_${slot.callId}`,
          output_index: slot.index,
          arguments: slot.args || "{}",
        }),
      )
    }
    frames.push(
      this.frame("response.output_item.done", {
        output_index: slot.index,
        item: this.functionCallItem(slot, "completed"),
      }),
    )
    return frames
  }

  /** Close every still-open item, in output_index order, before a terminal event. */
  private closeOpenItems(): string[] {
    const closers: Array<{ index: number; close: () => string[] }> = []
    if (this.reasoningStarted && !this.reasoningDone)
      closers.push({ index: this.reasoningIndex, close: () => this.closeReasoningItem() })
    if (this.textStarted && !this.textDone) closers.push({ index: this.textIndex, close: () => this.closeTextItem() })
    for (const slot of this.toolSlots.values())
      if (!slot.done) closers.push({ index: slot.index, close: () => this.closeToolItem(slot) })
    return closers.sort((a, b) => a.index - b.index).flatMap((entry) => entry.close())
  }

  push(event: StreamEvent): string[] {
    switch (event.type) {
      case "text-start":
        return this.ensureTextItem()
      case "text-delta": {
        const frames = this.ensureTextItem()
        ResponsesStreamTranslator.appendFragment(this.textFragments, this.textOrder, String(event.id), event.text)
        frames.push(
          this.frame("response.output_text.delta", {
            item_id: `msg_${this.meta.id}`,
            output_index: this.textIndex,
            content_index: 0,
            delta: event.text,
          }),
        )
        return frames
      }
      case "text-end": {
        // The end event's authoritative text replaces this fragment's
        // accumulated deltas. The aggregated message item stays open
        // until finish (a later fragment may still follow); its done
        // events are emitted there with the final text.
        if (event.text !== undefined)
          ResponsesStreamTranslator.setFragment(this.textFragments, this.textOrder, String(event.id), event.text)
        return []
      }
      case "reasoning-start":
        return this.ensureReasoningItem()
      case "reasoning-delta": {
        const frames = this.ensureReasoningItem()
        ResponsesStreamTranslator.appendFragment(
          this.reasoningFragments,
          this.reasoningOrder,
          String(event.id),
          event.text,
        )
        frames.push(
          this.frame("response.reasoning_summary_text.delta", {
            item_id: `rs_${this.meta.id}`,
            output_index: this.reasoningIndex,
            summary_index: 0,
            delta: event.text,
          }),
        )
        return frames
      }
      case "reasoning-end": {
        if (event.text !== undefined)
          ResponsesStreamTranslator.setFragment(
            this.reasoningFragments,
            this.reasoningOrder,
            String(event.id),
            event.text,
          )
        return []
      }
      case "tool-input-start": {
        if (this.toolSlots.has(String(event.id))) return []
        const slot: ResponsesToolSlot = {
          callId: String(event.id),
          index: this.nextIndex++,
          name: event.name,
          args: "",
          argsDone: false,
          done: false,
        }
        this.toolSlots.set(slot.callId, slot)
        return [
          this.frame("response.output_item.added", {
            output_index: slot.index,
            item: this.functionCallItem(slot, "in_progress"),
          }),
        ]
      }
      case "tool-input-delta": {
        const slot = this.toolSlots.get(String(event.id))
        if (!slot) return []
        slot.args += event.text
        return [
          this.frame("response.function_call_arguments.delta", {
            item_id: `fc_${slot.callId}`,
            output_index: slot.index,
            delta: event.text,
          }),
        ]
      }
      case "tool-input-end": {
        const slot = this.toolSlots.get(String(event.id))
        return slot ? this.closeToolItem(slot) : []
      }
      case "tool-call": {
        const existing = this.toolSlots.get(String(event.id))
        if (existing) {
          if (existing.done) return []
          if (!existing.args) existing.args = JSON.stringify(event.input ?? {})
          return this.closeToolItem(existing)
        }
        const slot: ResponsesToolSlot = {
          callId: String(event.id),
          index: this.nextIndex++,
          name: event.name,
          args: JSON.stringify(event.input ?? {}),
          argsDone: false,
          done: false,
        }
        this.toolSlots.set(slot.callId, slot)
        const frames = [
          this.frame("response.output_item.added", {
            output_index: slot.index,
            item: this.functionCallItem(slot, "in_progress"),
          }),
        ]
        if (slot.args)
          frames.push(
            this.frame("response.function_call_arguments.delta", {
              item_id: `fc_${slot.callId}`,
              output_index: slot.index,
              delta: slot.args,
            }),
          )
        frames.push(...this.closeToolItem(slot))
        return frames
      }
      case "finish": {
        this.completed = true
        this.usage = event.usage
        const frames = this.closeOpenItems()
        frames.push(
          this.frame("response.completed", {
            response: {
              ...this.base("completed"),
              output: this.outputItems(),
              ...(event.usage ? { usage: responsesUsageBody(event.usage) } : {}),
            },
          }),
        )
        return frames
      }
      default:
        return []
    }
  }
}

// ------------------------------------------------------------ messages door
//
// The same universal door in the Anthropic Messages dialect (#1146;
// Drew, 2026-11-02: "allow v1 messages for any model"). Every model the
// other doors serve — route names and direct catalog provider/model
// refs alike — is addressable here too, whether the caller's dialect
// matches the resolved provider's native dialect or not: the request
// is translated to and from the same canonical internal shapes, and
// the provider layer speaks its native dialect from there. Stateless
// like the other doors: no session is created or stored. Anthropic
// request features this wave does not carry (thinking blocks and
// thinking configuration, document blocks, server tools, MCP servers)
// fail loudly at parse time, naming the shape, instead of being
// silently dropped or forwarded blindly.

export const messageId = () => `msg_${randomBytes(12).toString("hex")}`

export interface ParsedMessagesRequest {
  readonly modelLabel: string
  readonly stream: boolean
  readonly input: CompletionInput
}

export type ParseMessagesResult =
  | { readonly ok: true; readonly value: ParsedMessagesRequest }
  | { readonly ok: false; readonly error: string }

/**
 * Anthropic reports `input_tokens` as the non-cached portion only, with
 * cache reads/writes as separate fields; the canonical Usage carries
 * the inclusive total plus the breakdown, so the non-cached portion is
 * recovered here (preferring the breakdown the protocol mapper stored).
 */
export const messagesUsageBody = (usage: Usage | undefined) => {
  if (!usage) return { input_tokens: 0, output_tokens: 0 }
  const cacheRead = usage.cacheReadInputTokens ?? 0
  const cacheWrite = usage.cacheWriteInputTokens ?? 0
  const nonCached = usage.nonCachedInputTokens ?? Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite)
  return {
    input_tokens: nonCached,
    output_tokens: usage.outputTokens ?? 0,
    ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}),
  }
}

const stopSequenceOf = (metadata: unknown): string | null => {
  if (!isRecord(metadata)) return null
  for (const value of Object.values(metadata)) {
    if (isRecord(value) && typeof value.stopSequence === "string") return value.stopSequence
  }
  return null
}

const messagesStop = (
  normalized: string,
  raw: string | undefined,
  hasToolCalls: boolean,
  stopSequence: string | null,
) => {
  if (raw === "stop_sequence") return { stop_reason: "stop_sequence", stop_sequence: stopSequence }
  if (hasToolCalls && normalized !== "length") return { stop_reason: "tool_use", stop_sequence: null }
  switch (normalized) {
    case "length":
      return { stop_reason: "max_tokens", stop_sequence: null }
    case "tool-calls":
      return { stop_reason: "tool_use", stop_sequence: null }
    case "content-filter":
      return { stop_reason: "refusal", stop_sequence: null }
    default:
      return { stop_reason: "end_turn", stop_sequence: null }
  }
}

export const messagesBody = (args: {
  readonly id: string
  readonly model: string
  readonly response: TextResponse
}) => {
  const content: Array<Record<string, unknown>> = []
  const reasoning = Message.reasoning(args.response.message)
  if (reasoning) content.push({ type: "thinking", thinking: reasoning, signature: "" })
  const text = Message.text(args.response.message)
  if (text) content.push({ type: "text", text })
  const toolCalls = Message.toolCalls(args.response.message)
  for (const call of toolCalls)
    content.push({ type: "tool_use", id: String(call.id), name: call.name, input: call.input ?? {} })
  const stop = messagesStop(
    args.response.finish.reason,
    args.response.finish.raw,
    toolCalls.length > 0,
    stopSequenceOf(args.response.message.native),
  )
  return {
    id: args.id,
    type: "message",
    role: "assistant",
    model: args.model,
    content,
    stop_reason: stop.stop_reason,
    stop_sequence: stop.stop_sequence,
    usage: messagesUsageBody(args.response.usage),
  }
}

const parseMessagesImage = (block: Record<string, unknown>): ContentPart | string => {
  if (!isRecord(block.source)) return "image blocks must carry a source object"
  if (block.source.type === "base64") {
    if (typeof block.source.media_type !== "string" || typeof block.source.data !== "string")
      return "image base64 sources must carry media_type and data"
    if (!block.source.media_type.startsWith("image/")) return `unsupported image media_type: ${block.source.media_type}`
    return MediaPart.make(Media.base64(block.source.data, block.source.media_type))
  }
  if (block.source.type === "url") {
    if (typeof block.source.url !== "string") return "image url sources must carry a url"
    return MediaPart.make(Media.url(block.source.url))
  }
  return `unsupported image source type: ${String(block.source.type)} (supported: base64, url)`
}

const parseMessagesToolResult = (
  block: Record<string, unknown>,
  toolNames: Map<string, string>,
): ContentPart | string => {
  if (typeof block.tool_use_id !== "string") return "tool_result blocks must carry tool_use_id"
  let result: unknown = ""
  let resultType: "text" | "json" | "error" = "text"
  if (typeof block.content === "string") {
    result = block.content
  } else if (Array.isArray(block.content)) {
    const texts: string[] = []
    let structured: unknown
    let hasStructured = false
    for (const item of block.content) {
      if (!isRecord(item)) return "tool_result content blocks must be objects"
      if (item.type === "text") {
        if (typeof item.text !== "string") return "tool_result text blocks must carry text"
        texts.push(item.text)
        continue
      }
      if (item.type === "json") {
        structured = item.json
        hasStructured = true
        continue
      }
      return `unsupported tool_result content block type: ${String(item.type)}`
    }
    if (hasStructured && texts.length) return "tool_result content must not mix text and json blocks in this door"
    if (hasStructured) {
      result = structured
      resultType = "json"
    } else {
      result = texts.join("")
    }
  } else if (block.content !== undefined) {
    return "tool_result content must be a string or an array of blocks"
  }
  if (block.is_error === true) resultType = "error"
  return ToolResultPart.make({
    id: block.tool_use_id,
    name: toolNames.get(block.tool_use_id) ?? "tool",
    result,
    resultType,
  })
}

const parseMessagesBlocks = (
  entry: Record<string, unknown>,
  toolNames: Map<string, string>,
): { readonly parts: ContentPart[]; readonly toolResults: ContentPart[] } | string => {
  const parts: ContentPart[] = []
  const toolResults: ContentPart[] = []
  if (typeof entry.content === "string") {
    if (entry.content) parts.push(TextPart.make(entry.content))
    return { parts, toolResults }
  }
  if (!Array.isArray(entry.content)) return "message content must be a string or an array of blocks"
  if (entry.content.length === 0) return "messages must carry at least one content block"
  for (const block of entry.content) {
    if (!isRecord(block) || typeof block.type !== "string") return "content blocks must be objects with a type"
    if (block.type === "text") {
      if (typeof block.text !== "string") return "text blocks must carry text"
      parts.push(TextPart.make(block.text))
      continue
    }
    if (block.type === "image") {
      if (entry.role !== "user") return "image blocks are only supported in user messages"
      const image = parseMessagesImage(block)
      if (typeof image === "string") return image
      parts.push(image)
      continue
    }
    if (block.type === "tool_use") {
      if (entry.role !== "assistant") return "tool_use blocks are only supported in assistant messages"
      if (typeof block.id !== "string" || typeof block.name !== "string")
        return "tool_use blocks must carry an id and a name"
      toolNames.set(block.id, block.name)
      parts.push(ToolCallPart.make({ id: block.id, name: block.name, input: block.input ?? {} }))
      continue
    }
    if (block.type === "tool_result") {
      if (entry.role !== "user") return "tool_result blocks are only supported in user messages"
      const result = parseMessagesToolResult(block, toolNames)
      if (typeof result === "string") return result
      toolResults.push(result)
      continue
    }
    if (block.type === "thinking" || block.type === "redacted_thinking")
      return `${block.type} blocks in input are not supported by this door (they are provider-internal and cannot round-trip)`
    return `unsupported content block type: ${block.type}`
  }
  if (toolResults.length && parts.length)
    return "tool_result blocks must not be mixed with other content blocks in one message in this door; send them in their own user message"
  return { parts, toolResults }
}

export const parseMessagesRequest = (body: unknown): ParseMessagesResult => {
  if (!isRecord(body)) return { ok: false, error: "request body must be a JSON object" }
  for (const field of ["thinking", "context_management", "mcp_servers", "container", "service_tier"] as const) {
    if (body[field] !== undefined) return { ok: false, error: `${field} is not supported by this door` }
  }
  if (isRecord(body.metadata) && body.metadata.user_id !== undefined)
    return { ok: false, error: "metadata.user_id is not supported by this door" }
  if (!Array.isArray(body.messages)) return { ok: false, error: "messages must be an array" }
  if (typeof body.max_tokens !== "number") return { ok: false, error: "max_tokens is required and must be a number" }
  const model = parseModel(body.model)
  if (typeof model === "string") return { ok: false, error: model }

  const tools: ToolDefinition.Input[] = []
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return { ok: false, error: "tools must be an array" }
    for (const tool of body.tools) {
      if (!isRecord(tool)) return { ok: false, error: "each tool must be an object" }
      if (typeof tool.type === "string" && tool.type !== "custom")
        return { ok: false, error: `server tools are not supported by this door: ${tool.type}` }
      if (typeof tool.name !== "string") return { ok: false, error: "tools must carry a name" }
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isRecord(tool.input_schema) ? tool.input_schema : { type: "object", properties: {} },
      })
    }
  }

  let toolChoice: ToolChoice.Input | undefined
  if (body.tool_choice !== undefined) {
    if (!isRecord(body.tool_choice)) return { ok: false, error: "unsupported tool_choice" }
    const disable = body.tool_choice.disable_parallel_tool_use === true ? { disableParallelToolUse: true } : {}
    if (body.tool_choice.type === "auto") toolChoice = { type: "auto", ...disable }
    else if (body.tool_choice.type === "any") toolChoice = { type: "required", ...disable }
    else if (body.tool_choice.type === "none") toolChoice = { type: "none" }
    else if (body.tool_choice.type === "tool") {
      if (typeof body.tool_choice.name !== "string")
        return { ok: false, error: "tool_choice of type tool must carry a name" }
      toolChoice = { type: "tool", name: body.tool_choice.name, ...disable }
    } else return { ok: false, error: `unsupported tool_choice type: ${String(body.tool_choice.type)}` }
  }

  let system: string | undefined
  if (typeof body.system === "string") {
    system = body.system
  } else if (Array.isArray(body.system)) {
    const texts: string[] = []
    for (const block of body.system) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string")
        return { ok: false, error: "only text blocks are supported in the system field by this door" }
      texts.push(block.text)
    }
    system = texts.join("")
  } else if (body.system !== undefined) {
    return { ok: false, error: "system must be a string or an array of text blocks" }
  }

  if (
    body.stop_sequences !== undefined &&
    (!Array.isArray(body.stop_sequences) || !body.stop_sequences.every((s) => typeof s === "string"))
  )
    return { ok: false, error: "stop_sequences must be an array of strings" }

  const messages: Array<Message | Message.Input> = []
  const toolNames = new Map<string, string>()
  for (const entry of body.messages) {
    if (!isRecord(entry) || typeof entry.role !== "string")
      return { ok: false, error: "each message must be an object with a role" }
    if (entry.role === "system")
      return { ok: false, error: "system content belongs in the top-level system field, not in messages" }
    if (entry.role !== "user" && entry.role !== "assistant")
      return { ok: false, error: `unsupported message role: ${entry.role}` }
    if (entry.content === undefined) return { ok: false, error: "each message must carry content" }
    const parsedBlocks = parseMessagesBlocks(entry, toolNames)
    if (typeof parsedBlocks === "string") return { ok: false, error: parsedBlocks }
    if (parsedBlocks.toolResults.length) {
      messages.push(Message.tool(parsedBlocks.toolResults[0] as ToolResultPart))
      for (const extra of parsedBlocks.toolResults.slice(1)) messages.push(Message.tool(extra as ToolResultPart))
      continue
    }
    messages.push(
      entry.role === "user"
        ? Message.user(parsedBlocks.parts as Message.UserContentInput)
        : Message.assistant(parsedBlocks.parts as Message.AssistantContentInput),
    )
  }

  return {
    ok: true,
    value: {
      modelLabel: model.label,
      stream: body.stream === true,
      input: {
        model: model.ref,
        system: system || undefined,
        messages,
        tools: tools.length ? tools : undefined,
        toolChoice,
        generation: {
          ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
          ...(typeof body.top_p === "number" ? { topP: body.top_p } : {}),
          ...(typeof body.top_k === "number" ? { topK: body.top_k } : {}),
          maxTokens: body.max_tokens,
          ...(Array.isArray(body.stop_sequences) ? { stop: body.stop_sequences as string[] } : {}),
        },
      },
    },
  }
}

const messagesFrame = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

export const PING_FRAME = messagesFrame("ping", {})

/**
 * Anthropic error envelope for this door: `{type: "error", error:
 * {type, message}}` — deliberately NOT the OpenAI-shaped `errorBody`
 * the chat/responses doors use.
 */
export const messagesErrorBody = (message: string, type: string) => ({ type: "error", error: { type, message } })

export const messagesErrorFrame = (message: string, type = "api_error") =>
  `event: error\ndata: ${JSON.stringify(messagesErrorBody(message, type))}\n\n`

interface MessagesBlockSlot {
  readonly index: number
  closed: boolean
}

/**
 * Stateful Anthropic SSE translator: internal LLM events in, typed
 * Messages frames out. `start()` emits `message_start` plus a `ping`
 * (the dialect's keep-alive event); text, thinking, and tool_use
 * content blocks follow the content_block_start/delta/stop grammar
 * with per-block indices; the finish event closes any open block, then
 * emits `message_delta` (stop_reason plus cumulative usage) and
 * `message_stop`. A provider failure terminates the stream with an
 * `error` event — never a clean `message_stop` over partial output.
 */
export class MessagesStreamTranslator {
  failed = false
  private nextIndex = 0
  private readonly textBlocks = new Map<string, MessagesBlockSlot>()
  private readonly reasoningBlocks = new Map<string, MessagesBlockSlot>()
  private readonly toolBlocks = new Map<string, MessagesBlockSlot & { name: string }>()
  private usage: Usage | undefined

  constructor(private readonly meta: { readonly id: string; readonly model: string }) {}

  /** The error event for a stream that failed, in place of `message_stop`. */
  fail(message: string, type?: string): string {
    this.failed = true
    return messagesErrorFrame(message, type)
  }

  start(): string {
    return (
      messagesFrame("message_start", {
        message: {
          id: this.meta.id,
          type: "message",
          role: "assistant",
          model: this.meta.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: messagesUsageBody(undefined),
        },
      }) + PING_FRAME
    )
  }

  private open(map: Map<string, MessagesBlockSlot>, id: string, block: Record<string, unknown>): string {
    const slot = { index: this.nextIndex++, closed: false }
    map.set(id, slot)
    return messagesFrame("content_block_start", { index: slot.index, content_block: block })
  }

  private close(slot: MessagesBlockSlot): string {
    slot.closed = true
    return messagesFrame("content_block_stop", { index: slot.index })
  }

  push(event: StreamEvent): string[] {
    switch (event.type) {
      case "text-start": {
        if (this.textBlocks.has(String(event.id))) return []
        return [this.open(this.textBlocks, String(event.id), { type: "text", text: "" })]
      }
      case "text-delta": {
        const frames: string[] = []
        if (!this.textBlocks.has(String(event.id)))
          frames.push(this.open(this.textBlocks, String(event.id), { type: "text", text: "" }))
        const slot = this.textBlocks.get(String(event.id))!
        frames.push(
          messagesFrame("content_block_delta", { index: slot.index, delta: { type: "text_delta", text: event.text } }),
        )
        return frames
      }
      case "text-end": {
        const slot = this.textBlocks.get(String(event.id))
        return slot && !slot.closed ? [this.close(slot)] : []
      }
      case "reasoning-start": {
        if (this.reasoningBlocks.has(String(event.id))) return []
        return [this.open(this.reasoningBlocks, String(event.id), { type: "thinking", thinking: "" })]
      }
      case "reasoning-delta": {
        const frames: string[] = []
        if (!this.reasoningBlocks.has(String(event.id)))
          frames.push(this.open(this.reasoningBlocks, String(event.id), { type: "thinking", thinking: "" }))
        const slot = this.reasoningBlocks.get(String(event.id))!
        frames.push(
          messagesFrame("content_block_delta", {
            index: slot.index,
            delta: { type: "thinking_delta", thinking: event.text },
          }),
        )
        return frames
      }
      case "reasoning-end": {
        const slot = this.reasoningBlocks.get(String(event.id))
        return slot && !slot.closed ? [this.close(slot)] : []
      }
      case "tool-input-start": {
        if (this.toolBlocks.has(String(event.id))) return []
        const slot = { index: this.nextIndex++, closed: false, name: event.name }
        this.toolBlocks.set(String(event.id), slot)
        return [
          messagesFrame("content_block_start", {
            index: slot.index,
            content_block: { type: "tool_use", id: String(event.id), name: event.name, input: {} },
          }),
        ]
      }
      case "tool-input-delta": {
        const slot = this.toolBlocks.get(String(event.id))
        if (!slot) return []
        return [
          messagesFrame("content_block_delta", {
            index: slot.index,
            delta: { type: "input_json_delta", partial_json: event.text },
          }),
        ]
      }
      case "tool-input-end": {
        const slot = this.toolBlocks.get(String(event.id))
        return slot && !slot.closed ? [this.close(slot)] : []
      }
      case "tool-call": {
        const existing = this.toolBlocks.get(String(event.id))
        if (existing) return existing.closed ? [] : [this.close(existing)]
        const slot = { index: this.nextIndex++, closed: false, name: event.name }
        this.toolBlocks.set(String(event.id), slot)
        return [
          messagesFrame("content_block_start", {
            index: slot.index,
            content_block: { type: "tool_use", id: String(event.id), name: event.name, input: {} },
          }),
          messagesFrame("content_block_delta", {
            index: slot.index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(event.input ?? {}) },
          }),
          this.close(slot),
        ]
      }
      case "step-finish": {
        if (event.usage) this.usage = event.usage
        return []
      }
      case "finish": {
        const usage = event.usage ?? this.usage
        const frames: string[] = []
        for (const slot of [...this.textBlocks.values(), ...this.reasoningBlocks.values(), ...this.toolBlocks.values()])
          if (!slot.closed) frames.push(this.close(slot))
        const stop = messagesStop(event.reason, event.raw, this.toolBlocks.size > 0, stopSequenceOf(event.native))
        frames.push(
          messagesFrame("message_delta", {
            delta: { stop_reason: stop.stop_reason, stop_sequence: stop.stop_sequence },
            usage: messagesUsageBody(usage),
          }),
        )
        frames.push(messagesFrame("message_stop", {}))
        return frames
      }
      default:
        return []
    }
  }
}
