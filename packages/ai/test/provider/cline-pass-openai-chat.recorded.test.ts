import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { ai, Message, StreamEvent, ToolRuntime } from "../../src/effect.js"
import { OpenAICompatible } from "../../src/providers/openai-compatible.js"
import { toDefinitions } from "../../src/tool.js"
import { compileRequest } from "../../src/route/client.js"
import { recordedTests } from "../recorded-test.js"
import { weatherRuntimeTool, weatherToolName } from "../recorded-scenarios.js"
import { generateResponse } from "../lib/response.js"

// #1706/#1708 gateway-door coverage: cline-pass fronts several model families
// behind one OpenAI Chat baseURL. These cassettes pin what the door actually
// emits per family (delta dialect, parallel tool-call association, and
// thought-signature custody where the family replays one). Seated families
// per the live config: GLM and Kimi (no Gemini seat on this door).
const model = (id: string) =>
  OpenAICompatible.openaiCompatible({
    provider: "cline-pass",
    baseURL: "https://api.cline.bot/api/v1",
    apiKey: process.env.CLINE_PASS_API_KEY ?? "fixture",
  }).model(id)

const recorded = recordedTests({
  prefix: "openai-compatible-chat",
  provider: "cline-pass",
  protocol: "openai-chat",
  requires: ["CLINE_PASS_API_KEY"],
  tags: ["tool", "tool-loop", "continuation"],
})

const parallelRequest = (id: string) => {
  const target = model(id)
  const tools = [weatherRuntimeTool]
  return {
    target,
    tools,
    request: ai.request({
      model: target,
      system: "Call get_weather for every requested city in parallel, then answer in one short sentence.",
      prompt: "What is the weather in Paris and in Tokyo?",
      tools: toDefinitions(tools),
      cache: "none",
    }),
  }
}

for (const item of [
  { cassette: "cline-pass-glm-5.3", model: "cline-pass/glm-5.3" },
  { cassette: "cline-pass-glm-5.3-flash", model: "cline-pass/glm-5.3-flash" },
  { cassette: "cline-pass-glm-5.2", model: "cline-pass/glm-5.2" },
  { cassette: "cline-pass-kimi-k3", model: "cline-pass/kimi-k3" },
  { cassette: "cline-pass-kimi-k2.6", model: "cline-pass/kimi-k2.6" },
  { cassette: "cline-pass-kimi-k2.7-code", model: "cline-pass/kimi-k2.7-code" },
]) {
  describe(`ClinePass ${item.model} recorded`, () => {
    recorded.effect.with("parallel tool calls", { cassette: `${item.cassette}-parallel-tools` }, () => {
      const { tools, request } = parallelRequest(item.model)
      return Effect.gen(function* () {
        const first = yield* generateResponse(request)
        const calls = first.events.filter(StreamEvent.guards["tool-call"])
        expect(calls.map((call) => call.input)).toEqual([{ city: "Paris" }, { city: "Tokyo" }])

        const results = yield* Effect.forEach(calls, (call) => ToolRuntime.dispatch(tools, call))
        const continuation = {
          ...request,
          messages: [
            ...request.messages,
            first.message,
            ...calls.map((call, index) =>
              Message.tool({ id: call.id, name: call.name, result: results[index]!.result }),
            ),
          ],
        }
        const prepared = yield* compileRequest(continuation)
        const assistant = prepared.body.messages.find((message) => message.role === "assistant")
        // Tool-call association must survive the continuation: every recorded
        // id is replayed and the family's extra content (thought signature)
        // stays attached to the same tool call.
        expect(assistant?.role === "assistant" ? assistant.tool_calls?.map((call) => call.id) : undefined).toEqual(
          calls.map((call) => call.id),
        )
        expect(
          assistant?.role === "assistant" ? assistant.tool_calls?.map((call) => call.extra_content) : undefined,
        ).toEqual(calls.map((call) => call.providerMetadata?.["cline-pass"]?.extraContent))

        const second = yield* generateResponse(continuation)
        expect(second.events.filter(StreamEvent.guards["tool-call"])).toHaveLength(0)
        expect(second.text).toMatch(/Paris/)
        expect(second.text).toMatch(/Tokyo/)
      })
    }, 90_000)
  })
}
