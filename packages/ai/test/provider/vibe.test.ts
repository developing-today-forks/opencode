import { internal } from "../../src/api-internal.js"
import { expect } from "bun:test"
import { Effect } from "effect"
import { ai, Message, ToolDefinition } from "../../src/effect.js"
import { MistralChat } from "../../src/protocols/mistral-chat.js"
import { Vibe } from "../../src/providers/vibe.js"
import { compileRequest } from "../../src/route/client.js"
import { Endpoint } from "../../src/route/endpoint.js"
import { it } from "../lib/effect.js"
import { dynamicResponse, fixedResponse, observe } from "../lib/http.js"
import { sseEvents } from "../lib/sse.js"
import { generateResponse } from "../lib/response.js"

const model = Vibe.configure({ apiKey: "fixture-key" }).model("mistral-vibe-cli-latest")

const chunk = (delta: object, finishReason: string | null = null, usage?: object) => ({
  choices: [{ delta, finish_reason: finishReason }],
  usage,
})

it.effect("Vibe provider stays wired to the Mistral Chat protocol", () =>
  Effect.sync(() => {
    expect(Vibe.id).toBe("_vibe")
    expect(Vibe.provider.id).toBe("_vibe")
    expect(typeof Vibe.model).toBe("function")
    expect(Vibe.route.name).toBe(MistralChat.api.name)
    expect(model.provider).toBe("_vibe")
  }),
)

it.effect("Vibe route points at the binary's endpoint", () =>
  Effect.gen(function* () {
    const request = ai.request({ model, prompt: "Hello" })
    const compiled = yield* compileRequest(request)
    const url = (yield* Endpoint.render(internal(model.api), { request, body: compiled.body })).toString()
    expect(url).toBe("https://api.mistral.ai/v1/chat/completions")
  }),
)

it.effect("default model carries the binary's request defaults: temperature 1.0, thinking high, no top_p", () =>
  Effect.gen(function* () {
    const compiled = yield* compileRequest(ai.request({ model, prompt: "hi" }))
    const body = compiled.body as Record<string, unknown>
    expect(body.model).toBe("mistral-vibe-cli-latest")
    expect(body.temperature).toBe(1.0)
    expect(body.reasoning_effort).toBe("high")
    expect(body.top_p).toBeUndefined()
  }),
)

it.effect("the binary's alias for the default model gets the same defaults", () =>
  Effect.gen(function* () {
    const alias = Vibe.configure({ apiKey: "fixture-key" }).model("mistral-medium-3.5")
    const compiled = yield* compileRequest(ai.request({ model: alias, prompt: "hi" }))
    const body = compiled.body as Record<string, unknown>
    expect(body.temperature).toBe(1.0)
    expect(body.reasoning_effort).toBe("high")
  }),
)

it.effect("caller topP suppresses the preset temperature for the default model and its alias", () =>
  Effect.gen(function* () {
    const withTopP = Vibe.configure({ apiKey: "fixture-key", topP: 0.9 })
    const defaultModel = withTopP.model("mistral-vibe-cli-latest")
    const defaultBody = (yield* compileRequest(ai.request({ model: defaultModel, prompt: "hi" }))).body as Record<
      string,
      unknown
    >
    const alias = withTopP.model("mistral-medium-3.5")
    const aliasBody = (yield* compileRequest(ai.request({ model: alias, prompt: "hi" }))).body as Record<
      string,
      unknown
    >

    expect(defaultBody.temperature).toBeUndefined()
    expect(defaultBody.top_p).toBe(0.9)
    expect(aliasBody.temperature).toBeUndefined()
    expect(aliasBody.top_p).toBe(0.9)
  }),
)

it.effect("caller-supplied generation and provider options win over the preset defaults", () =>
  Effect.gen(function* () {
    const custom = Vibe.configure({
      apiKey: "fixture-key",
      temperature: 0.2,
      providerOptions: { reasoningEffort: "off" },
    }).model("mistral-vibe-cli-latest")
    const compiled = yield* compileRequest(ai.request({ model: custom, prompt: "hi" }))
    const body = compiled.body as Record<string, unknown>
    expect(body.temperature).toBe(0.2)
    expect(body.reasoning_effort).toBe("off")
  }),
)

it.effect("non-default presets get no invented defaults", () =>
  Effect.gen(function* () {
    const codestral = Vibe.configure({ apiKey: "fixture-key" }).model("codestral-latest")
    const compiled = yield* compileRequest(ai.request({ model: codestral, prompt: "hi" }))
    const body = compiled.body as Record<string, unknown>
    expect(body.model).toBe("codestral-latest")
    expect(body.temperature).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
  }),
)

it.effect("tools lower through the Mistral Chat route; parallel_tool_calls follows the provider option", () =>
  Effect.gen(function* () {
    const tools = [
      ToolDefinition.make({
        name: "get_weather",
        description: "Get weather",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      }),
    ]
    const compiled = yield* compileRequest(ai.request({ model, messages: [Message.user("weather?")], tools }))
    const body = compiled.body as { tools?: Array<{ function?: { name?: string } }> }
    expect(body.tools?.[0]?.function?.name).toBe("get_weather")

    const parallel = Vibe.configure({ apiKey: "fixture-key", providerOptions: { parallelToolCalls: true } }).model(
      "mistral-vibe-cli-latest",
    )
    const compiledParallel = yield* compileRequest(
      ai.request({ model: parallel, messages: [Message.user("weather?")], tools }),
    )
    expect((compiledParallel.body as Record<string, unknown>).parallel_tool_calls).toBe(true)
  }),
)

// #2232 (from #1707 §1-G2): the combined fixture — reasoningEffort "high" and
// a tool call in ONE request. The preset tests and the tools test above cover
// each half separately; this one pins the interaction so neither the preset
// path nor the tool-lowering path can drop the other's output.
it.effect("tools lower alongside reasoning_effort high: preset default and explicit provider option", () =>
  Effect.gen(function* () {
    const tools = [
      ToolDefinition.make({
        name: "get_weather",
        description: "Get weather",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      }),
    ]
    // Oracle: the compiled wire body carries BOTH the preset's
    // reasoning_effort/temperature and the lowered tool definition.
    const preset = yield* compileRequest(ai.request({ model, messages: [Message.user("weather?")], tools }))
    const presetBody = preset.body as {
      reasoning_effort?: string
      temperature?: number
      tools?: Array<{ function?: { name?: string } }>
    }
    expect(presetBody.reasoning_effort).toBe("high")
    expect(presetBody.temperature).toBe(1.0)
    expect(presetBody.tools?.[0]?.function?.name).toBe("get_weather")

    const explicit = Vibe.configure({
      apiKey: "fixture-key",
      providerOptions: { reasoningEffort: "high" },
    }).model("mistral-vibe-cli-latest")
    const explicitCompiled = yield* compileRequest(
      ai.request({ model: explicit, messages: [Message.user("weather?")], tools }),
    )
    const explicitBody = explicitCompiled.body as {
      reasoning_effort?: string
      tools?: Array<{ function?: { name?: string } }>
    }
    expect(explicitBody.reasoning_effort).toBe("high")
    expect(explicitBody.tools?.[0]?.function?.name).toBe("get_weather")
  }),
)

it.effect("stream: SSE chunks become text + usage, and the only auth header is the Bearer key", () =>
  Effect.gen(function* () {
    const calls: Array<{ headers: Headers }> = []
    const response = yield* generateResponse(ai.request({ model, prompt: "hi" })).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const { call } = yield* observe([], input)
            calls.push({ headers: call.headers })
            return input.respond(
              sseEvents(
                chunk({ content: "Hello" }),
                chunk({ content: " world" }),
                chunk({}, "stop", {
                  prompt_tokens: 11,
                  completion_tokens: 5,
                  total_tokens: 16,
                  prompt_tokens_details: { cached_tokens: 3 },
                }),
              ),
              { headers: { "content-type": "text/event-stream" } },
            )
          }),
        ),
      ),
    )
    expect(response.text).toBe("Hello world")
    expect(response.usage).toMatchObject({ inputTokens: 11, outputTokens: 5, totalTokens: 16 })
    expect(response.usage?.cacheReadInputTokens).toBe(3)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer fixture-key")
  }),
)

// Oracle: a local capture of the real mistral-vibe 3.1.0 wire — every
// chat/completions request carries
// metadata: {call_source: "vibe_code", host_kind: "local",
// call_type: "main_call", session_id}. call_source is the metering key
// for the Vibe quota marts; session_id is per-session and not stamped.
it.effect("wire body carries the binary's attribution stamp (metadata.call_source meters Vibe usage)", () =>
  Effect.gen(function* () {
    const bodies: Array<string> = []
    yield* ai.generate(ai.request({ model, prompt: "hi" })).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const { call } = yield* observe([], input)
            bodies.push(call.body)
            return input.respond(sseEvents(chunk({ content: "ok" }, "stop")), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
    )
    expect(bodies).toHaveLength(1)
    const body = JSON.parse(bodies[0] ?? "{}") as { metadata?: Record<string, unknown> }
    expect(body.metadata).toEqual({ call_source: "vibe_code", host_kind: "local", call_type: "main_call" })
  }),
)

it.effect("caller-supplied metadata wins over the stamp, per key", () =>
  Effect.gen(function* () {
    const stamped = Vibe.configure({
      apiKey: "fixture-key",
      http: { body: { metadata: { call_type: "sub_call", session_id: "sess-1" } } },
    }).model("mistral-vibe-cli-latest")
    const bodies: Array<string> = []
    yield* ai.generate(ai.request({ model: stamped, prompt: "hi" })).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const { call } = yield* observe([], input)
            bodies.push(call.body)
            return input.respond(sseEvents(chunk({ content: "ok" }, "stop")), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
    )
    expect(bodies).toHaveLength(1)
    const body = JSON.parse(bodies[0] ?? "{}") as { metadata?: Record<string, unknown> }
    expect(body.metadata).toEqual({
      call_source: "vibe_code",
      host_kind: "local",
      call_type: "sub_call",
      session_id: "sess-1",
    })
  }),
)

it.effect("credential resolution feeds the auth header (keyring tier, via injected sources)", () =>
  Effect.gen(function* () {
    const keyed = Vibe.configure({
      sources: {
        env: {},
        readFile: () => undefined,
        keyringLookup: async (service) => (service === "ai.mistral.vibe" ? "keyring-key" : undefined),
      },
    }).model("mistral-vibe-cli-latest")
    const calls: Array<{ headers: Headers }> = []
    const response = yield* generateResponse(ai.request({ model: keyed, prompt: "hi" })).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const { call } = yield* observe([], input)
            calls.push({ headers: call.headers })
            return input.respond(sseEvents(chunk({ content: "ok" }, "stop")), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
    )
    expect(response.text).toBe("ok")
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer keyring-key")
  }),
)

it.effect("absent credential fails with the not-signed-in guidance, before any request", () =>
  Effect.gen(function* () {
    const unsigned = Vibe.configure({
      sources: { env: {}, readFile: () => undefined, keyringLookup: async () => undefined },
    }).model("mistral-vibe-cli-latest")
    const result = yield* ai
      .generate(ai.request({ model: unsigned, prompt: "hi" }))
      .pipe(Effect.provide(fixedResponse(sseEvents(chunk({ content: "unreachable" }, "stop")))), Effect.result)
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") expect(JSON.stringify(result.failure)).toContain("vibe --setup")
  }),
)

// #1900 oracle: the muse-direct/antigravity transport shape. A 401 means
// the cached credential is dead (rotated/revoked): the transport
// invalidates it, re-prepares so auth re-resolves, and retries exactly
// once - the pre-rotation key must not be sent again after the trigger.
it.effect("a 401 invalidates the credential, re-resolves the rotated key, and retries exactly once", () =>
  Effect.gen(function* () {
    const env: Record<string, string | undefined> = { MISTRAL_API_KEY: "stale-key" }
    const rotated = Vibe.configure({
      sources: { env, readFile: () => undefined, keyringLookup: async () => undefined },
    }).model("mistral-vibe-cli-latest")
    const calls: Array<{ headers: Headers }> = []
    const seen: Array<{ method: string; url: string; headers: Headers; body: string }> = []
    const response = yield* generateResponse(ai.request({ model: rotated, prompt: "hi" })).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const { call, nth } = yield* observe(seen, input)
            calls.push({ headers: call.headers })
            if (nth === 1) {
              // The key is rotated while the first request is in flight;
              // Mistral rejects the stale one.
              env.MISTRAL_API_KEY = "rotated-key"
              return input.respond(JSON.stringify({ error: { message: "unauthorized" } }), {
                status: 401,
                headers: { "content-type": "application/json" },
              })
            }
            return input.respond(sseEvents(chunk({ content: "recovered" }, "stop")), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
    )
    expect(response.text).toBe("recovered")
    expect(calls).toHaveLength(2)
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer " + "stale-key")
    expect(calls[1]?.headers.get("authorization")).toBe("Bearer " + "rotated-key")
  }),
)

it.effect("a second 401 is terminal - the retry happens exactly once", () =>
  Effect.gen(function* () {
    const dead = Vibe.configure({
      sources: {
        env: { MISTRAL_API_KEY: "dead-key" },
        readFile: () => undefined,
        keyringLookup: async () => undefined,
      },
    }).model("mistral-vibe-cli-latest")
    let calls = 0
    const result = yield* ai.generate(ai.request({ model: dead, prompt: "hi" })).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.sync(() => {
            calls += 1
            return input.respond(JSON.stringify({ error: { message: "unauthorized" } }), {
              status: 401,
              headers: { "content-type": "application/json" },
            })
          }),
        ),
      ),
      Effect.result,
    )
    expect(result._tag).toBe("Failure")
    expect(calls).toBe(2)
  }),
)
