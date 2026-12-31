import { expect, test } from "bun:test"
import { Usage } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { CopilotModels } from "@opencode/core/github-copilot/models"
import { CopilotPricing } from "@opencode/core/github-copilot/pricing"
import { SessionUsage } from "@opencode/core/session/usage"
import { Model } from "@opencode/core/model"
import { Effect } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

const tokens = (input: number) => ({ input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
const cost = (model: string) => {
  const prices = CopilotPricing.get(model)
  if (!prices?.length) throw new Error("Missing positive pricing fixture")
  return prices
}

// Independent oracle: official Copilot table, USD/1M, checked 2026-12-14.
// A threshold applies to the whole request and includes cached prompt tokens.
test("published whole-request tier boundaries use literal official costs", () => {
  for (const [model, prompt, expected] of [
    ["claude-haiku-5.5", 100_000, 0.01],
    ["claude-haiku-5.5", 100_001, 0.0500005],
    ["gpt-6-luna", 272_000, 0.0272],
    ["gpt-6-luna", 272_001, 0.0544002],
    ["gpt-6.1-terra", 272_000, 0.272],
    ["gpt-6.1-terra", 272_001, 0.544002],
    ["gpt-6.1-sol", 272_000, 0.544],
    ["gpt-6.1-sol", 272_001, 1.088004],
  ] as const)
    expect(SessionUsage.calculateCost(cost(model), tokens(prompt))).toBeCloseTo(expected, 12)
  expect(
    SessionUsage.calculateCost(cost("gpt-6.1-sol"), {
      ...tokens(2),
      cache: { read: 271_998, write: 0 },
    }),
  ).toBeCloseTo(0.0272038, 12)
  expect(
    SessionUsage.calculateCost(cost("gpt-6.1-sol"), {
      ...tokens(2),
      cache: { read: 272_000, write: 0 },
    }),
  ).toBeCloseTo(0.054408, 12)
})

test("cache writes and disjoint visible/reasoning output reproduce the independent Opus golden receipt", () => {
  expect(
    SessionUsage.calculateCost(cost("claude-opus-5.5"), {
      input: 2,
      output: 273,
      reasoning: 7233,
      cache: { read: 164455, write: 3930 },
    }),
  ).toBeCloseTo(0.202669, 12)
  // TTL alone is not Copilot billing proof. Preserve reported finite cost,
  // including zero, rather than inventing a Copilot 1h surcharge.
  const usage = new Usage({
    nonCachedInputTokens: 4,
    cacheWriteInputTokens: 31318,
    outputTokens: 4,
    cost: { usd: 0.25064, source: "provider" },
  })
  expect(SessionUsage.record(usage, cost("claude-opus-5.5")).cost).toBe(Money.USD.make(0.25064))
  expect(
    SessionUsage.record(new Usage({ ...usage, cost: { usd: 0, source: "provider" } }), cost("claude-opus-5.5")).cost,
  ).toBe(Money.USD.zero)
  expect(CopilotPricing.get("unlisted-model")).toBeUndefined()
})

test("Copilot discovery fills omitted writes/tiers and preserves explicit advertised write prices", async () => {
  const item = (id: string, billing?: object) => ({
    model_picker_enabled: true,
    id,
    name: id,
    version: id + "-2026-12-14",
    billing,
    capabilities: {
      family: "test",
      limits: { max_output_tokens: 1000, max_prompt_tokens: 1_000_000 },
      supports: { tool_calls: true },
    },
  })
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          item("unlisted-missing"),
          item("unlisted-incomplete", {
            token_prices: { batch_size: 1_000_000, default: { input_price: 10, output_price: 50 } },
          }),
          item("unlisted-invalid-batch", {
            token_prices: {
              batch_size: 0,
              default: { input_price: 10, output_price: 50, cache_read_price: 1, cache_write_price: 2 },
            },
          }),
          item("unlisted-free", {
            token_prices: {
              batch_size: 1_000_000,
              default: { input_price: 0, output_price: 0, cache_read_price: 0, cache_write_price: 0 },
            },
          }),
          item("claude-haiku-5.5"),
          item("gpt-6.1-sol"),
          item("gpt-6-luna", {
            token_prices: {
              batch_size: 1_000_000,
              default: { input_price: 10, output_price: 50, cache_read_price: 1, cache_write_price: 0 },
            },
          }),
          item("claude-opus-5.5", {
            token_prices: {
              batch_size: 1_000_000,
              default: { input_price: 400, output_price: 2000, cache_read_price: 20, cache_write_price: 0 },
            },
          }),
        ],
      }),
  })
  try {
    const models = await Effect.runPromise(
      HttpClient.HttpClient.pipe(
        Effect.flatMap((http) => CopilotModels.get(http, server.url.origin, {}, [])),
        Effect.provide(FetchHttpClient.layer),
      ),
    )
    expect(models.size).toBe(8)
    // Oracle: no official or complete advertised price means unknown, not free.
    for (const id of ["unlisted-missing", "unlisted-incomplete", "unlisted-invalid-batch"]) {
      const model = models.get(Model.ID.make(id))
      if (!model) throw new Error(`Missing unknown-price fixture: ${id}`)
      expect(model.cost).toEqual([])
      expect(SessionUsage.ledgerCost(Usage.make({ nonCachedInputTokens: 100 }), model.cost)).toBeUndefined()
    }
    const free = models.get(Model.ID.make("unlisted-free"))
    if (!free) throw new Error("Missing explicit-free fixture")
    expect(free.cost).toHaveLength(1)
    expect(SessionUsage.ledgerCost(Usage.make({ nonCachedInputTokens: 100 }), free.cost)).toBe(Money.USD.zero)
    expect(models.get(Model.ID.make("claude-haiku-5.5"))?.cost).toEqual(cost("claude-haiku-5.5"))
    expect(models.get(Model.ID.make("gpt-6.1-sol"))?.cost).toEqual(cost("gpt-6.1-sol"))
    expect(models.get(Model.ID.make("claude-opus-5.5"))?.cost[0]?.cache.write).toBe(Money.USDPerMillionTokens.zero)
    // token_prices.default is DEFAULT-TIER-ONLY, not an account-wide waiver.
    // No long-tier price is advertised here, so the published long row stands.
    const luna = models.get(Model.ID.make("gpt-6-luna"))
    if (!luna) throw new Error("Missing long-tier fixture")
    expect(luna.cost[0]?.cache.write).toBe(Money.USDPerMillionTokens.zero)
    expect(luna.cost[1]?.cache.write).toBe(Money.USDPerMillionTokens.make(0.25))
    expect(SessionUsage.calculateCost(luna.cost, { ...tokens(0), cache: { read: 0, write: 272_000 } })).toBeCloseTo(
      0,
      12,
    )
    expect(SessionUsage.calculateCost(luna.cost, { ...tokens(0), cache: { read: 0, write: 272_001 } })).toBeCloseTo(
      0.06800025,
      12,
    )
  } finally {
    await server.stop(true)
  }
})
