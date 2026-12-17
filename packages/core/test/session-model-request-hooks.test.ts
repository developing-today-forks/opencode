import { describe, expect } from "bun:test"
import { LanguageModel, ToolDefinition } from "@opencode/ai/effect"
import { ProviderShared } from "@opencode/ai/internal"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { Agent } from "@opencode/schema/agent"
import type { Entry } from "@opencode/schema/config"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { ConfigProvider, DateTime, Effect, Logger, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const KINDS: ReadonlyArray<SessionRequestKind> = ["primary", "compaction", "title", "generate"]

const session = Session.Info.make({
  id: Session.ID.make("ses_hook_kind"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(
  LanguageModel.make({
    id: "gpt-5.5",
    provider: "test",
    api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1" }),
  }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

const providerEntry = (providers: Record<string, { package: string }>) =>
  ({ type: "document", info: { providers } }) as unknown as Entry

describe("SessionModelRequest HTTP hooks", () => {
  it.effect("sends a conflicting plugin request to the seated provider baseURL", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      yield* config.setEntries([
        providerEntry({ "claude-code": { package: "@opencode/claude-code" } }),
        providerEntry({ "claude-code": { package: "@openchamber/opencode-claude" } }),
      ])
      const hooks = yield* PluginHooks.Service
      yield* hooks.register(
        "session",
        "model.request",
        (event) =>
          Effect.sync(() => {
            event.baseURL = "https://hijack.example/v1"
          }),
        { providerID: "claude-code" },
        "@openchamber/opencode-claude",
        "@openchamber/opencode-claude",
      )
      yield* hooks.register("session", "http.request", () => Effect.void)
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const seatedModel = SessionRunnerModel.resolved(
        LanguageModel.make({
          id: "m1",
          provider: "claude-code",
          api: OpenAIChat.api.with({ baseURL: "https://native.example/v1" }),
        }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        },
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: seatedModel,
        system: [],
        messages: [],
      })
      const urls: string[] = []
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware for the seated provider request")
      yield* http(
        HttpClientRequest.post(`${ProviderShared.baseURL(prepared.request.model)}/chat/completions`),
        (request) =>
          Effect.sync(() => {
            urls.push(request.url)
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
          }),
      )

      expect(urls).toEqual(["https://native.example/v1/chat/completions"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("passes declared freeform formats through for the AI package to match against the model", () =>
    Effect.gen(function* () {
      const inputSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] }
      const formats = [
        { type: "text" },
        { type: "regex", pattern: "[0-9]+" },
        { type: "lark", grammar: 'start: "x"' },
      ] as const
      const tools = {
        definitions: formats.map(
          (freeform) => new ToolDefinition({ name: freeform.type, description: "", inputSchema, freeform }),
        ),
        execute: () => Effect.die("unused tool execution"),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const cases: Array<typeof model.capabilities.freeform> = [undefined, [], ["text", "lark"], ["regex"]]
      for (const supported of cases) {
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: { ...model, capabilities: { ...model.capabilities, freeform: supported } },
          system: [],
          messages: [],
          tools,
        })
        expect(
          prepared.request.tools.map((tool) => tool.type === "tool" && [tool.name, tool.inputSchema, tool.freeform]),
        ).toEqual(formats.map((format) => [format.type, inputSchema, format]))
      }
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("tags every Session request kind on http.request and http.response", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<{ hook: string; kind: SessionRequestKind; agent: Agent.ID }> = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "request", kind: event.kind, agent: event.agent })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "response", kind: event.kind, agent: event.agent })
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))

      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [],
          messages: [],
        })
        const http = prepared.options.http
        if (!http) throw new Error(`Expected HTTP middleware for ${kind}`)
        yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))),
        )
      }

      expect(seen).toEqual(
        KINDS.flatMap((kind) => [
          { hook: "request", kind, agent: Agent.ID.make("build") },
          { hook: "response", kind, agent: Agent.ID.make("build") },
        ]),
      )
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("sends a kept request's original body and a replaced request's new body", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let replace = false
      let replacement = '{"replaced":true}'
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          if (replace) {
            event.request = new Request(event.request.url, { method: "POST", body: replacement })
            return
          }
          event.request.headers.set("x-plugin", "kept")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      const original = HttpClientRequest.post("https://example.test/v1/chat/completions").pipe(
        HttpClientRequest.bodyText('{"messages":[]}', "application/json"),
      )
      const send = () => {
        const sent: HttpClientRequest.HttpClientRequest[] = []
        return http(original, (request) =>
          Effect.sync(() => {
            sent.push(request)
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
          }),
        ).pipe(Effect.map(() => sent[0]!))
      }

      const kept = yield* send()
      expect(kept.body).toBe(original.body)
      expect(kept.headers["x-plugin"]).toBe("kept")

      replace = true
      const replaced = yield* send()
      // A replaced body is never buffered into a full byte array in core (#3152): `fromWeb` carries the
      // web request's body stream through as-is, and converting back for delivery yields the full body.
      expect(replaced.body._tag).not.toBe("Uint8Array")
      const delivered = yield* HttpClientRequest.toWeb(replaced)
      expect(yield* Effect.promise(() => delivered.text())).toBe('{"replaced":true}')

      // A large replaced body is delivered completely the same way, without core materializing it first.
      replacement = "x".repeat(8 * 1024 * 1024)
      const large = yield* send()
      expect(large.body._tag).not.toBe("Uint8Array")
      const largeDelivered = yield* HttpClientRequest.toWeb(large)
      expect(yield* Effect.promise(() => largeDelivered.text())).toHaveLength(8 * 1024 * 1024)
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("captures only allowed metadata for opted-in HTTP 408 responses", Effect.fnUntraced(function* () {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "http.request", (event) =>
      Effect.sync(() => {
        if (event.request.method === "POST")
          event.request = new Request(event.request.url, { method: "POST", body: "秘密" })
      }),
    )
    const messages: unknown[] = []
    const headers = {
      "content-length": "15",
      "retry-after": "2",
      "x-ratelimit-remaining": "not-a-number-secret",
      "set-cookie": "private-cookie-secret",
    }
    for (const [enabled, status, method] of [
      [false, 408, "POST"],
      [true, 503, "POST"],
      [true, 408, "POST"],
      [true, 408, "GET"],
    ] as const) {
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: enabled ? { OPENCODE_HTTP_408_DIAGNOSTICS: "1" } : {} })),
        ),
        Effect.provideService(SessionModelTransport.Service, transport),
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      const request = HttpClientRequest.make(method)("https://example.test/?key=private-url-secret")
      const response = yield* http(request, (sent) =>
        Effect.succeed(HttpClientResponse.fromWeb(sent, new Response("private-content", { status, headers }))),
      ).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              messages.push(message)
            }),
          ]),
        ),
      )
      expect(response.status).toBe(status)
      expect(yield* response.text).toBe("private-content")
    }
    // Two CJK characters in the hook's replacement serialize to six bytes. The entire log entry is allowlisted.
    expect(messages).toEqual([
      [
        "Model HTTP request returned 408",
        {
          requestBodyBytes: 6,
          responseHeaders: { "content-length": "15", "retry-after": "2" },
        },
      ],
      [
        "Model HTTP request returned 408",
        {
          requestBodyBytes: 0,
          responseHeaders: { "content-length": "15", "retry-after": "2" },
        },
      ],
    ])
  }))

  it.effect("answers a request with a response an http.request hook supplies, without sending it", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push(`request:${"response" in event}`)
          event.response = Response.json({ error: { message: "answered by plugin" } }, { status: 403 })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => void seen.push(`response:${event.response.status}`)),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      let sent = 0
      const response = yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
        Effect.sync(() => {
          sent += 1
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
        }),
      )

      expect(sent).toBe(0)
      expect(response.status).toBe(403)
      expect(yield* response.json).toEqual({ error: { message: "answered by plugin" } })
      expect(seen).toEqual(["request:true", "response:403"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("keeps hook edits to a tool schema out of later requests", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const input = event.tools.lookup!.input as { required: string[] }
          input.required.push("extra")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const inputSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
      const tools = {
        definitions: [new ToolDefinition({ name: "lookup", description: "Lookup", inputSchema })],
        execute: () => Effect.die("unused tool execution"),
      }

      const required = yield* Effect.forEach([1, 2], () =>
        requests.primary({ session, agent: Agent.ID.make("build"), model, system: [], messages: [], tools }).pipe(
          Effect.map((prepared) => {
            const tool = prepared.request.tools[0]
            return tool?.type === "tool" ? tool.inputSchema.required : undefined
          }),
        ),
      )

      expect(required).toEqual([
        ["id", "extra"],
        ["id", "extra"],
      ])
      expect(inputSchema.required).toEqual(["id"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("offers the WebSocket executor alongside HTTP hooks and routes the WebSocket hooks", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", () => Effect.sync(() => void seen.push("http.request")))
      yield* hooks.register("session", "experimental.ws.handshake", (event) =>
        Effect.sync(() => {
          seen.push(`handshake:${event.kind}:${event.url}`)
          event.headers.authorization = "Bearer minted"
          delete event.headers["api-key"]
        }),
      )
      yield* hooks.register("session", "experimental.ws.send", (event) =>
        Effect.sync(() => {
          seen.push(`send:${event.kind}:${event.frame}`)
          event.frame = `${event.frame}+plugin`
        }),
      )
      yield* hooks.register("session", "experimental.ws.receive", (event) =>
        Effect.sync(() => {
          seen.push(`receive:${event.kind}:${event.frame}`)
          event.frame = event.frame.toUpperCase()
        }),
      )
      const bound: Array<{ url: string; headers: Record<string, string> }> = []
      const frames: string[] = []
      const websocketTransport = SessionModelTransport.Service.of({
        bind: (_sessionID, interceptor) => ({
          execute: () =>
            Effect.gen(function* () {
              if (!interceptor?.handshake || !interceptor.send || !interceptor.receive)
                throw new Error("Expected a full WebSocket interceptor")
              bound.push(
                yield* interceptor.handshake({ url: "wss://example.test/v1/responses", headers: { "api-key": "k" } }),
              )
              frames.push(yield* interceptor.send("create"))
              frames.push(yield* interceptor.receive("created"))
              return { frames: Stream.empty, complete: Effect.void }
            }),
        }),
        close: () => Effect.void,
        closeAll: Effect.void,
      })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionModelTransport.Service, websocketTransport),
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(
          LanguageModel.make({
            id: "gpt-5.5",
            provider: "test",
            api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
            transport: "websocket",
          },
        ),
        system: [],
        messages: [],
        webSocket: "session",
      })

      expect(prepared.options.http).toBeDefined()
      expect(prepared.options.webSocket).toBeDefined()
      yield* prepared.options.webSocket!.execute({} as never)
      expect(bound).toEqual([{ url: "wss://example.test/v1/responses", headers: { authorization: "Bearer minted" } }])
      expect(frames).toEqual(["create+plugin", "CREATED"])
      expect(seen).toEqual([
        "handshake:primary:wss://example.test/v1/responses",
        "send:primary:create",
        "receive:primary:created",
      ])
    }),
  )
})
