/**
 * Façade parity suite (#1152) — HTTP-level replay pairs.
 *
 * The translation-level pairs live in
 * packages/core/test/facade-parity.test.ts (recorded door wire
 * shapes diffed against the façade's translators). This file replays
 * the same recorded requests through the REAL server handler with a
 * fake Generate service, pinning the parts only the handler decides:
 * status codes, error envelopes, SSE framing, and that tool names
 * reach generation verbatim (the muse attestation case, §9.1 — the
 * handler never renames; the muse backend's aliasing, when it
 * engages, is Generate's target-scoped step, #1443).
 *
 * The clef/systemone family (#1410) is appended at the bottom:
 * its recordings come from bin/clef-proxy.mjs + clef-proxy.test.mjs
 * and one live capture against the running door (2026-11-02).
 * The claude-code door (#1412) is appended at the very bottom:
 * its recordings come from bin/claude-code-proxy.mjs +
 * claude-code-proxy.test.mjs.
 *
 * Door recordings cited per test are transcribed from
 * developing-today/code bin/ (opencode-route-proxy.mjs,
 * codex-proxy.mjs, muse-proxy.mjs, commandcode-proxy.mjs) and their test files — see the
 * core suite's header for provenance and per-door verdicts.
 *
 * RE-RUN (laptop): cd packages/server && bun run test test/facade-parity.test.ts
 */
import { OpenAIDecisions, SystemOne as SystemOneProtocol } from "@opencode/ai/protocols"
import { collect } from "../../ai/src/loop"
import { bind } from "../../ai/test/lib/model"
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { StreamEvent, type TextResponse } from "@opencode/ai/effect"
import { Generate, type CompletionInput } from "@opencode/core/generate"
import { Embeddings } from "@opencode/core/embeddings"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { ModelRoute } from "@opencode/core/model-route"
import { Provider } from "@opencode/core/provider"
import { SystemOne } from "@opencode/core/systemone"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Effect, Layer, Stream } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const events = [
  StreamEvent.textDelta({ id: "t1", text: "Hello" }),
  StreamEvent.textDelta({ id: "t1", text: " world" }),
  StreamEvent.finish({ reason: "stop", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }),
]
/** Fold a canonical event sequence into the `TextResponse` a non-streaming call returns, through the real collector. */
const responseOf = (events: ReadonlyArray<StreamEvent>): TextResponse => {
  const collected = Effect.runSync(collect(Stream.fromIterable(events)))
  return {
    message: collected.message,
    finish: collected.finish,
    ...(collected.usage === undefined ? {} : { usage: collected.usage }),
  }
}
const response = responseOf(events)

const QUOTA_MESSAGE = "Subscription quota exhausted; resets at 2026-11-03T04:00:00Z"
const CREDIT_MESSAGE =
  "CommandCode execution failed: POST /alpha/generate \u2192 400 error: You have insufficient credits to make this request. Please purchase more credits to continue using the service."
type Mode = "ok" | "quota" | "selection" | "failure" | "credits"
let mode: Mode = "ok"
const captured: CompletionInput[] = []
const nativeDecisionCalls: Parameters<Generate.Interface["decisions"]>[0][] = []
const decisionExecutorCalls: SystemOne.DecisionExecutorInput[] = []
const fake = makeLocationNode({
  service: Generate.Service,
  layer: Layer.succeed(
    Generate.Service,
    Generate.Service.of({
      image: () => Effect.die("unused"),
      transcription: () => Effect.die("unused"),
      speech: () => Effect.die("unused"),
      decisions: (input) => {
        nativeDecisionCalls.push(input)
        return Effect.succeed({
          answers: [
            {
              name: "probe",
              type: "choice",
              choice: "blue",
              probabilities: [
                { value: "blue", probability: 0.9 },
                { value: "table", probability: 0.1 },
              ],
              confidence: 0.8,
            },
          ],
        })
      },
      video: {
        start: () => Effect.die("unused"),
        status: () => Effect.die("unused"),
        result: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
      },
      text: () => Effect.die("unused"),
      complete: (input) => {
        captured.push(input)
        if (mode === "quota") return Effect.fail(new Generate.QuotaError({ message: QUOTA_MESSAGE }))
        if (mode === "failure") return Effect.fail(new Generate.UnavailableError({ message: "upstream exploded" }))
        if (mode === "credits") return Effect.fail(new Generate.UnavailableError({ message: CREDIT_MESSAGE }))
        if (mode === "selection")
          return Effect.fail(new Generate.ModelSelectionError({ message: "no candidate for model" }))
        return Effect.succeed(response)
      },
      stream: (input) => {
        captured.push(input)
        if (mode === "quota") return Stream.fail(new Generate.QuotaError({ message: QUOTA_MESSAGE }))
        if (mode === "failure") return Stream.fail(new Generate.UnavailableError({ message: "upstream exploded" }))
        if (mode === "credits") return Stream.fail(new Generate.UnavailableError({ message: CREDIT_MESSAGE }))
        if (mode === "selection")
          return Stream.fail(new Generate.ModelSelectionError({ message: "no candidate for model" }))
        return Stream.fromIterable(events)
      },
    }),
  ),
  deps: [],
})

const fakeEmbeddings = makeLocationNode({
  service: Embeddings.Service,
  layer: Layer.succeed(
    Embeddings.Service,
    Embeddings.Service.of({
      embed: (input) =>
        Effect.succeed({
          vectors: input.inputs.map((text) => [text.length, 0.5, 0.25]),
          promptTokens: 7,
        }),
    }),
  ),
  deps: [],
})

const setup = Effect.gen(function* () {
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-facade-parity-")))
  const global = path.join(tmp.path, "global")
  yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
  yield* Effect.promise(() =>
    fs.writeFile(path.join(global, "opencode.json"), JSON.stringify({ model: "base/default" })),
  )
  return yield* ServerFetch.make(
    {
      database: { path: ":memory:" },
      config: { directory: global },
      fs: { filewatcher: false },
      models: { fetch: false },
    },
    { overrides: [Generate.node.replace(fake), Embeddings.node.replace(fakeEmbeddings)] },
  )
})

const post = (handler: (request: Request) => Promise<Response>, url: string, body: unknown) =>
  Effect.promise(() =>
    handler(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  )

it.live("chat non-streaming: 200 with the shared door contract (object, usage, finish_reason)", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "workhorse",
      messages: [{ role: "user", content: "hi" }],
    })
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as {
      object: string
      choices: Array<{ message: { content: string | null }; finish_reason: string }>
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
    }
    // All three doors answer this shape on success (route: leaf
    // verbatim; codex: sendSuccess; muse: responsesToChatCompletion).
    expect(body.object).toBe("chat.completion")
    expect(body.choices[0]?.message.content).toBe("Hello world")
    expect(body.choices[0]?.finish_reason).toBe("stop")
    expect(body.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 })
  }),
)

it.live("chat streaming: role chunk, usage-bearing finish chunk, [DONE]", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "workhorse",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    // Grammar shared with the route door's relayed leaf stream and
    // the muse door's translated stream; the codex door matches
    // except it omits role on the first chunk (core suite, codex
    // streaming case).
    expect(text).toContain('"role":"assistant"')
    expect(text).toContain('"prompt_tokens":5')
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true)
  }),
)

it.live(
  "quota failure, non-streaming: 429 rate_limit_error, reset hint preserved in the message, no Retry-After header (#1441)",
  () =>
    Effect.gen(function* () {
      mode = "quota"
      const handler = yield* setup
      const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
        model: "workhorse",
        messages: [{ role: "user", content: "hi" }],
      })
      // Door recordings for the same upstream quota failure:
      //   route proxy: 502 {error:{message:"leaf HTTP 429: …", type:"proxy_error"}}
      //   muse:        429, upstream error body verbatim (rate_limit_error)
      //   codex:       500 {error:{message:"Codex execution failed: …"}} (no type)
      // Façade (this assertion, #1441): the design §2 quota shape —
      // 429 with the reset hint preserved inside the message. This is a
      // spec-conformant divergence from the route-proxy DOOR, which
      // itself still answers 502 for the same failure (recorded above);
      // the door side is not re-recorded, the façade follows the spec.
      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBeNull()
      const body = (yield* Effect.promise(() => res.json())) as { error: { message: string; type: string } }
      expect(body.error.type).toBe("rate_limit_error")
      expect(body.error.message).toContain("Subscription quota exhausted")
      expect(body.error.message).toContain("resets at 2026-11-03T04:00:00Z")
      mode = "ok"
    }),
)

it.live("quota failure on the responses door, non-streaming: 429 rate_limit_error with the reset hint (#1441)", () =>
  Effect.gen(function* () {
    mode = "quota"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/responses", {
      model: "workhorse",
      input: "hi",
    })
    expect(res.status).toBe(429)
    const body = (yield* Effect.promise(() => res.json())) as { error: { message: string; type: string } }
    expect(body.error.type).toBe("rate_limit_error")
    expect(body.error.message).toContain("resets at 2026-11-03T04:00:00Z")
    mode = "ok"
  }),
)

it.live(
  "quota failure on the messages door, non-streaming: 429 rate_limit_error in the Anthropic envelope (#1441)",
  () =>
    Effect.gen(function* () {
      mode = "quota"
      const handler = yield* setup
      const res = yield* post(handler, "http://opencode.local/v1/messages", {
        model: "workhorse",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      })
      expect(res.status).toBe(429)
      const body = (yield* Effect.promise(() => res.json())) as {
        type: string
        error: { message: string; type: string }
      }
      expect(body.type).toBe("error")
      expect(body.error.type).toBe("rate_limit_error")
      expect(body.error.message).toContain("resets at 2026-11-03T04:00:00Z")
      mode = "ok"
    }),
)

it.live("non-quota upstream failure, non-streaming: still 502 server_error (#1441)", () =>
  Effect.gen(function* () {
    mode = "failure"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "workhorse",
      messages: [{ role: "user", content: "hi" }],
    })
    expect(res.status).toBe(502)
    const body = (yield* Effect.promise(() => res.json())) as { error: { message: string; type: string } }
    expect(body.error.type).toBe("server_error")
    expect(body.error.message).toContain("upstream exploded")
    mode = "ok"
  }),
)

it.live("quota failure, streaming: SSE error frame carries the message typed as a rate-limit failure (#1441)", () =>
  Effect.gen(function* () {
    mode = "quota"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "workhorse",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    // Door recordings: codex and muse frame a stream failure as
    // `data: {error:{message}}` then [DONE]; the route door writes
    // the same error frame (with type proxy_error) and just ends.
    // The stream is already open, so the 429 class rides in the
    // frame's error type instead of the HTTP status.
    expect(text).toContain('"error"')
    expect(text).toContain('"type":"rate_limit_error"')
    expect(text).toContain("Subscription quota exhausted")
    expect(text).toContain("resets at 2026-11-03T04:00:00Z")
    expect(text).not.toContain('"finish_reason":"stop"')
    mode = "ok"
  }),
)

it.live("quota failure, responses streaming: response.failed carries the hint and the rate-limit code (#1441)", () =>
  Effect.gen(function* () {
    mode = "quota"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/responses", {
      model: "workhorse",
      input: "hi",
      stream: true,
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    expect(text).toContain("event: response.failed")
    expect(text).not.toContain("event: response.completed")
    expect(text).toContain("Subscription quota exhausted")
    expect(text).toContain("resets at 2026-11-03T04:00:00Z")
    expect(text).toContain('"code":"rate_limit_exceeded"')
    mode = "ok"
  }),
)

it.live("quota failure, messages streaming: error event typed as a rate-limit failure (#1441)", () =>
  Effect.gen(function* () {
    mode = "quota"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/messages", {
      model: "workhorse",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    expect(text).toContain("event: error")
    expect(text).toContain('"type":"rate_limit_error"')
    expect(text).toContain("resets at 2026-11-03T04:00:00Z")
    expect(text).not.toContain("event: message_stop")
    mode = "ok"
  }),
)

it.live("attestation case over HTTP: shell/bash tools reach generation verbatim", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "workhorse",
      messages: [{ role: "user", content: "run echo hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "shell",
            description: "Run a shell command",
            parameters: { type: "object", properties: {} },
          },
        },
        {
          type: "function",
          function: { name: "bash", description: "Run a bash command", parameters: { type: "object", properties: {} } },
        },
      ],
    })
    expect(res.status).toBe(200)
    // Design §9.1 at the handler boundary: the handler must not
    // rename (no run_command / terminal aliases as the muse door
    // applies upstream), drop, or synthesize tool names — what
    // generation receives is the proof. Aliasing, when the resolved
    // target is the muse backend, happens inside Generate against
    // the resolved model (#1443; pinned end-to-end in
    // packages/core/test/muse-attestation.test.ts); this fake
    // Generate is upstream of that step, and the route target here
    // is not a muse model in any case.
    const input = captured.at(-1)
    expect(input?.tools?.map((t) => t.name)).toEqual(["shell", "bash"])
  }),
)

it.live("responses streaming: full §5 grammar over HTTP, completed output persists for chaining (#1442/#1149)", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/responses", {
      model: "workhorse",
      input: "Say hi",
      stream: true,
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    const parsed = text
      .split("\n\n")
      .filter(Boolean)
      .map(
        (chunk) =>
          JSON.parse(
            chunk
              .split("\n")
              .find((l) => l.startsWith("data: "))!
              .slice(6),
          ) as Record<string, unknown>,
      )
    expect(parsed.map((data) => data.type)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.output_item.done",
      "response.completed",
    ])
    expect(parsed.map((data) => data.sequence_number)).toEqual(parsed.map((_, index) => index))
    const completed = parsed.at(-1)?.response as {
      id: string
      status: string
      output: Array<{ type: string; content: Array<{ text: string }> }>
      usage: unknown
    }
    expect(completed.status).toBe("completed")
    expect(completed.output).toHaveLength(1)
    expect(completed.output[0]?.content[0]?.text).toBe("Hello world")
    expect(completed.usage).toEqual({ input_tokens: 5, output_tokens: 2, total_tokens: 7 })
    // The completed id chains: the persisted items are the items the
    // completed event reported, so a follow-up resolves (not a 404)
    // and generation sees the stored history ahead of the new input.
    const follow = yield* post(handler, "http://opencode.local/v1/responses", {
      model: "workhorse",
      input: "follow up",
      previous_response_id: completed.id,
    })
    expect(follow.status).toBe(200)
    const input = captured.at(-1)
    expect(JSON.stringify(input?.messages)).toContain("Hello world")
    expect(JSON.stringify(input?.messages)).toContain("follow up")
  }),
)

it.live("unknown previous_response_id: 404 with code response_not_found", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/responses", {
      model: "workhorse",
      input: "follow up",
      previous_response_id: "resp_does_not_exist",
    })
    // Façade (§4): OpenAI's expired-chain shape. Door contrast: the
    // route door 404s the whole /v1/responses path (proxy_error, no
    // code); the muse door relays whatever its upstream answers.
    expect(res.status).toBe(404)
    const body = (yield* Effect.promise(() => res.json())) as {
      error: { message: string; type: string; code?: string }
    }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.code).toBe("response_not_found")
  }),
)

it.live("model selection failure: 400 invalid_request_error", () =>
  Effect.gen(function* () {
    mode = "selection"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "workhorse",
      messages: [{ role: "user", content: "hi" }],
    })
    // Door contrast: route door answers an unknown route with 502
    // proxy_error; codex answers an unknown model with 400 and no
    // type. The façade's 400 matches codex's status, neither type.
    expect(res.status).toBe(400)
    const body = (yield* Effect.promise(() => res.json())) as { error: { message: string; type: string } }
    expect(body.error.type).toBe("invalid_request_error")
    mode = "ok"
  }),
)

// ------------------------------------------------------------ clef (systemone family, #1410)
//
// HTTP-level pairs for the systemone door: the recorded requests are
// OpenChamber's Jev shapes (routing/jev.js buildProbeRequest /
// buildPermissionRequest and the door's own test bodies), replayed
// through the real handler with a fake SystemOne service. The fake's
// failure modes are selected by a marker in `state`, standing in for
// the recorded upstream outcomes in the door's stub fixtures.

const fakeSystemOne = makeLocationNode({
  service: SystemOne.Service,
  layer: Layer.succeed(
    SystemOne.Service,
    SystemOne.Service.of({
      evaluate: (input) => {
        const marker = (input.state as { fake?: string } | undefined)?.fake
        if (marker === "missing-token")
          return Effect.fail(
            new SystemOne.UnavailableError({
              message: "Missing Cloudflare AI inference API token",
              status: 401,
              body: SystemOne.errorBody("Missing Cloudflare AI inference API token"),
            }),
          )
        if (marker === "upstream-502")
          return Effect.fail(
            new SystemOne.UnavailableError({
              message: "Cloudflare Workers AI Clef execution failed",
              status: 502,
              body: SystemOne.upstreamFailureBody(null),
            }),
          )
        if (marker === "timeout")
          return Effect.fail(
            new SystemOne.UnavailableError({
              message: "Cloudflare Workers AI Clef request timed out",
              status: 504,
              body: SystemOne.errorBody("Cloudflare Workers AI Clef request timed out"),
            }),
          )
        return Effect.succeed({
          answers: {
            probe: {
              type: "choice",
              choice: "blue",
              probabilities: { blue: 0.8947, table: 0.1053 },
              confidence: 0.6232,
            },
          },
        })
      },
      decisionExecutor: {
        run: (input) => {
          decisionExecutorCalls.push(input)
          return Effect.succeed({
            model: input.model,
            answers: { probe: { type: "noul", noul: 1 } },
            decisionId: "decision-1",
            finalLeg: "opencode-zen/jev-1.13-free",
            pool: "decision-free",
          })
        },
      },
    }),
  ),
  deps: [],
})

const systemOneModel = (providerID: string, id: string, type: Model.Type = "chat") => ({
  ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
  type,
})

const systemOneCatalog = [
  systemOneModel(String(ModelRoute.PROVIDER_ID), "decision"),
  systemOneModel(String(ModelRoute.PROVIDER_ID), "decision-fast"),
  systemOneModel(String(ModelRoute.PROVIDER_ID), "workhorse"),
  systemOneModel("opencode-zen", "jev-1.13-free", "decision"),
  systemOneModel("typesafe-ai", "jev-latest", "decision"),
  systemOneModel("openrouter", "typesafe/jev-1.13", "decision"),
  systemOneModel("vercel-ai-gateway", "typesafe-ai/jev", "decision"),
  systemOneModel("opencode-zen", "jev-1.13", "decision"),
  systemOneModel("google", "unrelated-decision", "decision"),
]

const systemOneProtocols = new Map<string, string>([
  ["opencode-zen/jev-1.13-free", "system-one"],
  ["typesafe-ai/jev-latest", "system-one"],
  ["openrouter/typesafe/jev-1.13", "system-one"],
  ["vercel-ai-gateway/typesafe-ai/jev", "openai-decisions"],
  ["opencode-zen/jev-1.13", "system-one"],
])

const setupSystemOneWithModels = (catalog: readonly Model.Info[] = systemOneCatalog) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-facade-parity-systemone-")))
    const global = path.join(tmp.path, "global")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(path.join(global, "opencode.json"), JSON.stringify({ model: "base/default" })),
    )
    const fakeModels = Layer.mock(Model.Service, {
      catalog: () => Effect.succeed(catalog.filter((model) => (model.type ?? "chat") === "chat")),
      available: (types) =>
        Effect.succeed(
          catalog.filter((model) => !model.hidden && (types === undefined || types.includes(model.type ?? "chat"))),
        ),
    })
    const fakeResolver = Layer.mock(ModelResolver.Service, {
      resolveDecision: (ref) => {
        const routeID = systemOneProtocols.get(`${ref.providerID}/${ref.id}`)
        if (routeID === undefined) return Effect.succeed(undefined)
        return Effect.succeed(
          bind<"decision">(
            (routeID === "system-one" ? SystemOneProtocol.api : OpenAIDecisions.api) as Parameters<
              typeof bind<"decision">
            >[0],
            ref.providerID,
            {
              id: ref.id,
            },
          ),
        )
      },
    })
    return yield* ServerFetch.make(
      {
        database: { path: ":memory:" },
        config: { directory: global },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          Generate.node.replace(fake),
          Embeddings.node.replace(fakeEmbeddings),
          SystemOne.node.replace(fakeSystemOne),
          Model.node.replace(fakeModels),
          ModelResolver.node.replace(fakeResolver),
        ],
      },
    )
  })

const setupSystemOne = setupSystemOneWithModels()

const probeBody = {
  state: { request: "Which of these is a colour: blue or table?" },
  questions: {
    probe: {
      type: "choice",
      instructions: "Pick the word that names a colour.",
      criteria: { blue: "A colour.", table: "A piece of furniture." },
    },
  },
  model: "@cf/cloudflare/clef-flash",
}

it.live("systemone: Clef success is normalized to the standard {model, answers} body", () =>
  Effect.gen(function* () {
    nativeDecisionCalls.length = 0
    const handler = yield* setupSystemOne
    const res = yield* post(handler, "http://opencode.local/v1/systemone", probeBody)
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as { model: string; answers: Record<string, unknown> }
    expect(body.model).toBe(probeBody.model)
    expect(body.answers.probe).toEqual({
      type: "choice",
      choice: "blue",
      probabilities: { blue: 0.8947, table: 0.1053 },
      confidence: 0.6232,
    })
  }),
)

it.live("systemone: configured decision routes use the executor seam and return identity headers", () =>
  Effect.gen(function* () {
    nativeDecisionCalls.length = 0
    decisionExecutorCalls.length = 0
    const handler = yield* setupSystemOne
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      model: "opencode-route/decision",
      state: { request: "blue or table" },
      questions: probeBody.questions,
      "x-effort": "high",
      "x-lean-order": ["fast", "accurate"],
      "x-tags": ["support", "priority"],
      "x-clauses": [{ name: "refund" }],
      "x-envelope": "full",
      "x-session": "session-1",
      "x-decision-id": "decision-1",
      "x-max-tries": 2,
      "x-default": { probe: { type: "choice", choice: "blue" } },
      "x-future": { ignored: true },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-opencode-decision-id")).toBe("decision-1")
    expect(res.headers.get("x-opencode-decision-leg")).toBe("opencode-zen/jev-1.13-free")
    expect(res.headers.get("x-opencode-decision-pool")).toBe("decision-free")
    const body = (yield* Effect.promise(() => res.json())) as {
      model: string
      answers: Record<string, unknown>
      "x-effort": string
      "x-session": string
      "x-decision-id"?: string
      "x-envelope"?: string
      "x-future"?: unknown
      "x-default"?: unknown
      "x-lean-order"?: string[]
      "x-tags"?: string[]
      "x-clauses"?: unknown[]
      "x-max-tries"?: number
    }
    expect(body.model).toBe("opencode-route/decision")
    expect(body.answers).toEqual({ probe: { type: "noul", noul: 1 } })
    expect(body["x-effort"]).toBe("high")
    expect(body["x-lean-order"]).toEqual(["fast", "accurate"])
    expect(body["x-tags"]).toEqual(["support", "priority"])
    expect(body["x-clauses"]).toEqual([{ name: "refund" }])
    expect(body["x-max-tries"]).toBe(2)
    expect(body["x-session"]).toBe("session-1")
    expect(body["x-decision-id"]).toBeUndefined()
    expect(body["x-envelope"]).toBeUndefined()
    expect(body["x-future"]).toBeUndefined()
    expect(body["x-default"]).toEqual({ probe: { type: "choice", choice: "blue" } })
    expect(decisionExecutorCalls).toHaveLength(1)
    expect(decisionExecutorCalls[0]?.envelope).toEqual({
      "x-effort": "high",
      "x-lean-order": ["fast", "accurate"],
      "x-tags": ["support", "priority"],
      "x-clauses": [{ name: "refund" }],
      "x-session": "session-1",
      "x-decision-id": "decision-1",
      "x-max-tries": 2,
      "x-default": { probe: { type: "choice", choice: "blue" } },
    })
    expect(nativeDecisionCalls).toHaveLength(0)
  }),
)

it.live("systemone: enabled hidden configured routes remain executable (execution catalog oracle)", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOneWithModels([
      ...systemOneCatalog,
      { ...systemOneModel(String(ModelRoute.PROVIDER_ID), "decision-hidden"), hidden: true },
    ])
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      model: "opencode-route/decision-hidden",
    })
    expect(res.status).toBe(200)
    expect((yield* Effect.promise(() => res.json())).model).toBe("opencode-route/decision-hidden")
  }),
)

it.live("systemone: only configured decision routes are accepted and the error model list is deterministic", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      model: "missing/model",
      state: {},
      questions: probeBody.questions,
    })
    expect(res.status).toBe(400)
    const body = (yield* Effect.promise(() => res.json())) as { error: string }
    expect(body.error).toBe(
      "Refused model 'missing/model': accepted models are opencode-route/decision, opencode-route/decision-fast, " +
        "opencode-zen/jev-1.13-free, typesafe-ai/jev-latest, openrouter/typesafe/jev-1.13, " +
        "opencode-zen/jev-1.13, @cf/cloudflare/clef*",
    )
    const unconfiguredRoute = yield* post(handler, "http://opencode.local/v1/systemone", {
      model: "opencode-route/decision-not-configured",
      state: {},
      questions: probeBody.questions,
    })
    expect(unconfiguredRoute.status).toBe(400)
    const unconfiguredBody = (yield* Effect.promise(() => unconfiguredRoute.json())) as { error: string }
    expect(unconfiguredBody.error.split("accepted models are ")[1]).not.toContain(
      "opencode-route/decision-not-configured",
    )
  }),
)

it.live("systemone: OpenAPI pins the standard body, recognized x-fields, response, and identity headers", () =>
  Effect.gen(function* () {
    const raw = yield* Effect.promise(() =>
      fs.readFile(path.join(import.meta.dir, "../../protocol/openapi.json"), "utf8"),
    )
    const spec = JSON.parse(raw) as {
      paths: {
        "/v1/systemone": {
          post: {
            requestBody: {
              content: {
                "application/json": { schema: { required: string[]; properties: Record<string, unknown> } }
              }
            }
            responses: {
              "200": {
                headers: Record<string, unknown>
                content: {
                  "application/json": { schema: { required: string[]; properties: Record<string, unknown> } }
                }
              }
            }
          }
        }
      }
    }
    const operation = spec.paths["/v1/systemone"].post
    const request = operation.requestBody.content["application/json"].schema
    const response = operation.responses["200"]
    expect(request.required).toEqual(["model", "state", "questions"])
    expect(Object.keys(request.properties)).toContain("x-default")
    expect(Object.keys(request.properties)).toContain("x-envelope")
    expect(response.content["application/json"].schema.required).toEqual(["model", "answers"])
    expect(Object.keys(response.headers).toSorted()).toEqual([
      "x-opencode-decision-id",
      "x-opencode-decision-leg",
      "x-opencode-decision-pool",
    ])
  }),
)

it.live("systemone: native models use the registered System One adapter and strip x-fields", () =>
  Effect.gen(function* () {
    nativeDecisionCalls.length = 0
    decisionExecutorCalls.length = 0
    const handler = yield* setupSystemOne
    const state = { request: "Which word is a colour?" }
    const questions = {
      probe: {
        type: "choice",
        instructions: "Pick the word that names a colour.",
        criteria: { blue: "A colour.", table: "A piece of furniture." },
      },
    }
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      model: "typesafe-ai/jev-latest",
      state,
      questions,
      "x-effort": "not-a-valid-effort",
      "x-private": "strip me",
    })
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as { model: string; answers: Record<string, unknown> }
    expect(body.model).toBe("typesafe-ai/jev-latest")
    expect(body.answers).toEqual({
      probe: {
        type: "choice",
        choice: "blue",
        probabilities: { blue: 0.9, table: 0.1 },
        confidence: 0.8,
      },
    })
    expect(nativeDecisionCalls).toHaveLength(1)
    expect(nativeDecisionCalls[0]?.model.providerID).toBe(Provider.ID.make("typesafe-ai"))
    expect(nativeDecisionCalls[0]?.model.id).toBe(Model.ID.make("jev-latest"))
    expect(nativeDecisionCalls[0]?.input).toEqual([{ type: "json", value: state }])
    expect(nativeDecisionCalls[0]?.questions).toEqual([
      {
        name: "probe",
        type: "choice",
        instructions: "Pick the word that names a colour.",
        choices: [
          { value: "blue", description: "A colour." },
          { value: "table", description: "A piece of furniture." },
        ],
      },
    ])
  }),
)

it.live("systemone: malformed decision x-fields are 400 before dispatch, but native and Clef ignore them", () =>
  Effect.gen(function* () {
    nativeDecisionCalls.length = 0
    decisionExecutorCalls.length = 0
    const handler = yield* setupSystemOne
    const invalidDecision = yield* post(handler, "http://opencode.local/v1/systemone", {
      model: "opencode-route/decision",
      state: {},
      questions: probeBody.questions,
      "x-effort": "turbo",
    })
    expect(invalidDecision.status).toBe(400)
    const invalidBody = (yield* Effect.promise(() => invalidDecision.json())) as { error: string }
    expect(invalidBody.error).toContain("x-effort")
    expect(decisionExecutorCalls).toHaveLength(0)

    for (const [field, value] of [
      ["x-effort", "turbo"],
      ["x-effort", ["high"]],
      ["x-lean-order", "fast"],
      ["x-tags", [1]],
      ["x-clauses", {}],
      ["x-session", 3],
      ["x-decision-id", {}],
      ["x-max-tries", 3],
      ["x-default", { probe: { type: "choice", choice: "" } }],
      ["x-envelope", true],
    ] as const) {
      const invalid = yield* post(handler, "http://opencode.local/v1/systemone", {
        model: "opencode-route/decision",
        state: {},
        questions: probeBody.questions,
        [field]: value,
      })
      expect(invalid.status).toBe(400)
    }
    expect(decisionExecutorCalls).toHaveLength(0)
    expect(nativeDecisionCalls).toHaveLength(0)

    const native = yield* post(handler, "http://opencode.local/v1/systemone", {
      model: "typesafe-ai/jev-latest",
      state: {},
      questions: probeBody.questions,
      "x-envelope": true,
      "x-effort": "turbo",
      "x-unknown": { malformed: true },
    })
    expect(native.status).toBe(200)

    const clef = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      "x-envelope": true,
      "x-effort": "turbo",
    })
    expect(clef.status).toBe(200)
  }),
)

it.live("systemone: the existing Clef family grammar remains accepted", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      model: "@cf/cloudflare/clef-custom-model",
    })
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as { model: string }
    expect(body.model).toBe("@cf/cloudflare/clef-custom-model")
  }),
)

it.live("systemone: array body is a 400 in the plain {error} envelope and never reaches the service (#2938)", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/v1/systemone", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "[1,2]",
        }),
      ),
    )
    expect(res.status).toBe(400)
    const body = (yield* Effect.promise(() => res.json())) as { error: string }
    expect(body).toEqual({ error: "Invalid JSON body: expected an object" })
  }),
)

it.live("systemone: malformed JSON is a 400, not a 500 (#690 discipline)", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/v1/systemone", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "not-json{",
        }),
      ),
    )
    expect(res.status).toBe(400)
    const body = (yield* Effect.promise(() => res.json())) as { error: string }
    expect(body.error).toContain("Invalid JSON body")
  }),
)

it.live("systemone: hostile model is a 400 with the door's refusal message (#2410)", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      model: "@cf/meta/llama-3.1-8b-instruct",
    })
    expect(res.status).toBe(400)
    const body = (yield* Effect.promise(() => res.json())) as { error: string }
    expect(body.error).toContain("Refused model")
  }),
)

it.live("systemone: missing token answers the door's 401 envelope", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      state: { fake: "missing-token" },
    })
    expect(res.status).toBe(401)
    const body = (yield* Effect.promise(() => res.json())) as { error: string }
    expect(body).toEqual({ error: "Missing Cloudflare AI inference API token" })
  }),
)

it.live("systemone: upstream failure answers the door's status + envelope; timeout is 504", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res502 = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      state: { fake: "upstream-502" },
    })
    expect(res502.status).toBe(502)
    const body502 = (yield* Effect.promise(() => res502.json())) as { error: string; details: unknown }
    expect(body502.error).toBe("Cloudflare Workers AI Clef execution failed")
    const res504 = yield* post(handler, "http://opencode.local/v1/systemone", {
      ...probeBody,
      state: { fake: "timeout" },
    })
    expect(res504.status).toBe(504)
    const body504 = (yield* Effect.promise(() => res504.json())) as { error: string }
    expect(body504).toEqual({ error: "Cloudflare Workers AI Clef request timed out" })
  }),
)

it.live("systemone: /v1/models carries the Clef floor alongside the route models", () =>
  Effect.gen(function* () {
    const handler = yield* setupSystemOne
    const res = yield* Effect.promise(() => handler(new Request("http://opencode.local/v1/models")))
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as { data: Array<{ id: string; owned_by: string }> }
    expect(body.data.filter((m) => m.owned_by === "cloudflare-workers-ai").map((m) => m.id)).toEqual([
      "@cf/cloudflare/clef",
      "@cf/cloudflare/clef-flash",
    ])
  }),
)

// ------------------------------------------------------------ claude-code door (#1412)
//
// Door recordings transcribed from developing-today/code
// bin/claude-code-proxy.mjs + bin/claude-code-proxy.test.mjs (see
// the core suite's claude-code section for the full pairs): the
// door answers a CLI failure with 500 `{error: {message: "Claude
// Code execution failed"}}` (bare, after its one fresh-session
// retry; no `type`) and, when streaming after first content,
// frames `Claude Code execution failed: <detail>` as an SSE error
// event followed by [DONE]. Its success bodies echo the bare CLI
// model id (resolveModel strips the provider prefix) and fold
// cache-read tokens into prompt_tokens.

it.live("claude-code model ref: 200, façade echoes the full provider/model ref as model", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "claude-code/claude-haiku-5-5",
      messages: [{ role: "user", content: "hi" }],
    })
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as { model: string; object: string }
    expect(body.object).toBe("chat.completion")
    // Door contrast: the door's resolveModel strips the provider
    // prefix and echoes the bare CLI id (claude-haiku-5-5); the
    // façade echoes the caller's ref (design §2 label rule).
    expect(body.model).toBe("claude-code/claude-haiku-5-5")
    const input = captured.at(-1)
    expect(String(input?.model?.providerID)).toBe("claude-code")
    expect(String(input?.model?.id)).toBe("claude-haiku-5-5")
  }),
)

it.live("claude-code single-model lookup: entry shape agrees with the door's models entries except owned_by", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* Effect.promise(() =>
      handler(new Request("http://opencode.local/v1/models/claude-code%2Fclaude-haiku-5-5")),
    )
    expect(res.status).toBe(200)
    const body = yield* Effect.promise(() => res.json())
    // Door recording: its /v1/models entries are {id, object:
    // "model", created: <now>, owned_by: "anthropic-claude-code"}
    // for the BARE CLI ids; the façade's lookup answers the
    // provider-prefixed ref with the same field shape, the
    // provider id as owner, and the façade's 0 created stamp.
    expect(body).toEqual({
      id: "claude-code/claude-haiku-5-5",
      object: "model",
      created: 0,
      owned_by: "claude-code",
    })
  }),
)

it.live("claude-code CLI failure, non-streaming: 502 server_error, detail preserved (door: bare 500)", () =>
  Effect.gen(function* () {
    mode = "failure"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "claude-code/claude-haiku-5-5",
      messages: [{ role: "user", content: "hi" }],
    })
    // Door recording for the same class of failure: 500 with
    // {error: {message: "Claude Code execution failed"}} and NO
    // type — the bare message after its one fresh-session retry
    // (core suite, claude-code CLI-failure case). The façade's
    // status is 502 and the envelope is typed, with the provider
    // detail preserved in the message.
    expect(res.status).toBe(502)
    const body = (yield* Effect.promise(() => res.json())) as { error: { message: string; type: string } }
    expect(body.error.type).toBe("server_error")
    expect(body.error.message).toContain("upstream exploded")
    mode = "ok"
  }),
)

it.live("claude-code CLI failure, streaming: SSE error frame + [DONE] — sentinel parity with the door", () =>
  Effect.gen(function* () {
    mode = "failure"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "claude-code/claude-haiku-5-5",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    // Door recording: a stream failure is one SSE error frame
    // (untyped, prefixed message) followed by `data: [DONE]`.
    // Façade whole-stream failure: the error frame carries the
    // message (and its type) and [DONE] follows — sentinel parity;
    // the mid-stream provider-error path differs (no [DONE]) and
    // is pinned in the core suite.
    expect(text).toContain('"error"')
    expect(text).toContain('"type":"server_error"')
    expect(text).toContain("upstream exploded")
    expect(text).toContain("data: [DONE]")
    expect(text).not.toContain('"finish_reason":"stop"')
    mode = "ok"
  }),
)

// ------------------------------------------------------------ commandcode door (#1411)
//
// Door recordings transcribed from developing-today/code
// bin/commandcode-proxy.mjs + bin/commandcode-proxy.test.mjs (see
// the core suite's commandcode section for the full pairs): the
// door answers a CLI failure with 502 `{error: {message:
// "CommandCode execution failed: <detail>"}}` — no `type` — and,
// when streaming, frames the same body as an SSE error event
// followed by [DONE]. The failure detail used here is the
// live-verified 2026-11-02 insufficient-credits run_error (the
// pool is empty; the provider is disabled fleet-wide — #1411).
// The fake's "credits" mode fails with Generate.UnavailableError
// because that is what the real chain produces for this door:
// the door's 502 (no quota code) classifies as a
// provider-internal failure, not the #1441 quota class.

it.live("commandcode model ref: 200, façade echoes the full provider/model ref as model", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "commandcode/deepseek/deepseek-v4-flash",
      messages: [{ role: "user", content: "hi" }],
    })
    expect(res.status).toBe(200)
    const body = (yield* Effect.promise(() => res.json())) as { model: string; object: string }
    expect(body.object).toBe("chat.completion")
    // Door contrast: the door's resolveModel strips the provider
    // prefix and echoes the bare CLI id (deepseek/deepseek-v4-flash);
    // the façade echoes the caller's ref (design §2 label rule).
    expect(body.model).toBe("commandcode/deepseek/deepseek-v4-flash")
    const input = captured.at(-1)
    expect(String(input?.model?.providerID)).toBe("commandcode")
    expect(String(input?.model?.id)).toBe("deepseek/deepseek-v4-flash")
  }),
)

it.live("commandcode single-model lookup: entry shape agrees with the door's models entries", () =>
  Effect.gen(function* () {
    mode = "ok"
    const handler = yield* setup
    const res = yield* Effect.promise(() =>
      handler(new Request("http://opencode.local/v1/models/commandcode%2Fdeepseek%2Fdeepseek-v4-flash")),
    )
    expect(res.status).toBe(200)
    const body = yield* Effect.promise(() => res.json())
    // Door recording: its /v1/models entries are {id, object:
    // "model", created: <now>, owned_by: "commandcode"} for the bare
    // CLI ids; the façade's lookup answers the provider-prefixed ref
    // with the same field shape (created is the façade's 0 stamp).
    expect(body).toEqual({
      id: "commandcode/deepseek/deepseek-v4-flash",
      object: "model",
      created: 0,
      owned_by: "commandcode",
    })
  }),
)

it.live("commandcode CLI failure, non-streaming: 502 server_error, CLI detail preserved in the message", () =>
  Effect.gen(function* () {
    mode = "credits"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "commandcode/deepseek/deepseek-v4-flash",
      messages: [{ role: "user", content: "hi" }],
    })
    // Door recording for the same failure: 502 with
    // {error: {message: "CommandCode execution failed: <detail>"}}
    // and NO type. Status parity (502); the façade's envelope is
    // typed and the message — the door's own prefixed message,
    // carried through the provider chain — is preserved verbatim
    // (core suite, commandcode CLI-failure case; live-verified on
    // #1411 against the real chain).
    expect(res.status).toBe(502)
    const body = (yield* Effect.promise(() => res.json())) as { error: { message: string; type: string } }
    expect(body.error.type).toBe("server_error")
    expect(body.error.message).toContain("CommandCode execution failed:")
    expect(body.error.message).toContain("insufficient credits")
    mode = "ok"
  }),
)

it.live("commandcode CLI failure, streaming: SSE error frame + [DONE] — sentinel parity with the door", () =>
  Effect.gen(function* () {
    mode = "credits"
    const handler = yield* setup
    const res = yield* post(handler, "http://opencode.local/v1/chat/completions", {
      model: "commandcode/deepseek/deepseek-v4-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })
    expect(res.status).toBe(200)
    const text = yield* Effect.promise(() => res.text())
    // Door recording: the same failure is one SSE error frame
    // (untyped, prefixed message) followed by `data: [DONE]`.
    // Façade: a whole-stream failure (the Generate stream fails
    // before any event) is framed by the handler's catchCause as
    // the same error frame — typed, with the door's message
    // carried through — and [DONE] DOES follow, because the
    // translator never marked the stream failed: sentinel parity
    // with the door. (The no-[DONE] case is only the mid-stream
    // provider-error EVENT path, pinned at translator level in
    // the core suite.)
    expect(text).toContain('"error"')
    expect(text).toContain("insufficient credits")
    expect(text).toContain("[DONE]")
    expect(text).not.toContain('"finish_reason":"stop"')
    mode = "ok"
  }),
)
