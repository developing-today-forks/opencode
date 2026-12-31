import { expect, test } from "bun:test"
import { Usage } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { SessionUsage } from "@opencode/core/session/usage"

// $1 per million fresh input tokens, so a million of them price at $1 from the catalog.
const costs = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
  },
]

test("ledger cost keeps missing usage/prices unknown and explicit reported zero known", () => {
  expect(SessionUsage.ledgerCost(undefined, costs)).toBeUndefined()
  expect(SessionUsage.ledgerCost(new Usage({}), costs)).toBeUndefined()
  // Output-only usage cannot establish the fresh-input charge; explicit input zero can.
  expect(SessionUsage.ledgerCost(new Usage({ outputTokens: 10 }), costs)).toBeUndefined()
  expect(SessionUsage.ledgerCost(new Usage({ nonCachedInputTokens: 0, outputTokens: 10 }), costs)).toBe(
    Money.USD.make(0.00002),
  )
  expect(SessionUsage.ledgerCost(new Usage({ nonCachedInputTokens: 1_000_000 }), [])).toBeUndefined()
  expect(SessionUsage.ledgerCost(new Usage({ cost: { usd: 0, source: "provider" } }), [])).toBe(Money.USD.zero)
  expect(
    SessionUsage.ledgerCost(
      new Usage({ nonCachedInputTokens: 1_000_000, cost: { usd: 0.25, source: "provider" } }),
      costs,
    ),
  ).toBe(Money.USD.make(0.25))
  expect(SessionUsage.ledgerCost(new Usage({ nonCachedInputTokens: 1_000_000 }), costs)).toBeUndefined()
  expect(SessionUsage.ledgerCost(new Usage({ nonCachedInputTokens: 1_000_000, outputTokens: 0 }), costs)).toBe(
    Money.USD.make(1),
  )
})

test("prices the tokens from the catalog when the endpoint reports no cost", () => {
  expect(SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000 }), costs).cost).toBe(Money.USD.make(1))
})

test("records the cost the endpoint reports instead of the catalog price", () => {
  expect(
    SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000, cost: { usd: 0.25, source: "provider" } }), costs)
      .cost,
  ).toBe(Money.USD.make(0.25))
})

test("falls back to the catalog price instead of throwing on a non-finite reported cost", () => {
  for (const cost of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(
      SessionUsage.record(
        new Usage({ nonCachedInputTokens: 1_000_000, cost: { usd: cost, source: "provider" } }),
        costs,
      ).cost,
    ).toBe(Money.USD.make(1))
    // The decision-generate path shares this guard: a non-finite cost yields no reported cost, not a throw.
    expect(SessionUsage.reportedCost(new Usage({ cost: { usd: cost, source: "provider" } }))).toBeUndefined()
  }
})

test("falls back to the catalog price on a negative reported cost", () => {
  // Chosen rule: a negative reported cost is not authoritative (mirroring billedAmount's >= 0 rule);
  // it falls back to catalog pricing rather than persisting as negative session spend.
  expect(
    SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000, cost: { usd: -0.25, source: "provider" } }), costs)
      .cost,
  ).toBe(Money.USD.make(1))
  expect(SessionUsage.reportedCost(new Usage({ cost: { usd: -0.25, source: "provider" } }))).toBeUndefined()
  expect(SessionUsage.reportedCost(new Usage({ cost: { usd: 0.25, source: "provider" } }))).toBe(Money.USD.make(0.25))
})

test("keeps a reported zero cost, as for a request a subscription covered", () => {
  const recorded = SessionUsage.record(
    new Usage({ nonCachedInputTokens: 1_000_000, cost: { usd: 0, source: "provider" } }),
    costs,
  )
  expect(recorded).toEqual({
    tokens: { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: Money.USD.zero,
    costKnown: true,
  })
  expect(recorded).not.toHaveProperty("contextTokens")
})

test("records billed-accurate cost while storing context-sized tokens for fallback, compaction, and raw_prompt_token", () => {
  const tiered = [
    {
      input: Money.USDPerMillionTokens.make(3),
      output: Money.USDPerMillionTokens.make(15),
      cache: {
        read: Money.USDPerMillionTokens.make(0.3),
        write: Money.USDPerMillionTokens.make(3.75),
      },
    },
    {
      tier: { type: "context" as const, size: 200_000 },
      input: Money.USDPerMillionTokens.make(6),
      output: Money.USDPerMillionTokens.make(22.5),
      cache: {
        read: Money.USDPerMillionTokens.make(0.6),
        write: Money.USDPerMillionTokens.make(7.5),
      },
    },
  ]

  // Anthropic server-side fallback: two 120k iterations sum to 240k billed input, while contextTokens is 120k.
  // Stored tokens scale proportionally to sum to 120k while cost stays billed-accurate on the full 240k.
  const fallback = SessionUsage.record(
    new Usage({
      nonCachedInputTokens: 40_000,
      cacheReadInputTokens: 200_000,
      outputTokens: 1_000,
      contextTokens: 120_000,
    }),
    tiered,
  )
  expect(fallback.tokens).toEqual({
    input: 20_000,
    output: 1_000,
    reasoning: 0,
    cache: { read: 100_000, write: 0 },
  })
  expect(fallback).not.toHaveProperty("contextTokens")
  // Billed at standard tier on full billed tokens: (40k * 3 + 1k * 15 + 200k * 0.3) / 1M = 0.195
  expect(fallback.cost).toBeCloseTo(0.195, 10)

  // Google Interactions raw_prompt_token: contextTokens exceeds billed prompt tokens; input is adjusted while
  // preserving cache breakdown, and cost is computed from billed tokens using contextTokens for tier selection.
  const google = SessionUsage.record(
    new Usage({
      nonCachedInputTokens: 10_000,
      cacheReadInputTokens: 50_000,
      outputTokens: 1_000,
      contextTokens: 250_000,
    }),
    tiered,
  )
  expect(google.tokens).toEqual({
    input: 200_000,
    output: 1_000,
    reasoning: 0,
    cache: { read: 50_000, write: 0 },
  })
  // Billed at >200k tier because contextTokens is 250k: (10k * 6 + 1k * 22.5 + 50k * 0.6) / 1M = 0.1125
  expect(google.cost).toBeCloseTo(0.1125, 10)

  // Without contextTokens, the same 240k input selects the >200k context tier: (40k * 6 + 1k * 22.5 + 200k * 0.6) / 1M = 0.3825
  const longContext = SessionUsage.record(
    new Usage({
      nonCachedInputTokens: 40_000,
      cacheReadInputTokens: 200_000,
      outputTokens: 1_000,
    }),
    tiered,
  )
  expect(longContext.tokens).toEqual({
    input: 40_000,
    output: 1_000,
    reasoning: 0,
    cache: { read: 200_000, write: 0 },
  })
  expect(longContext.cost).toBeCloseTo(0.3825, 10)
})

test("invalid contextTokens neither zero recorded tokens nor select the smallest tier (#3212)", () => {
  const tiered = [
    {
      input: Money.USDPerMillionTokens.make(3),
      output: Money.USDPerMillionTokens.make(15),
      cache: { read: Money.USDPerMillionTokens.make(0.3), write: Money.USDPerMillionTokens.make(3.75) },
    },
    {
      tier: { type: "context" as const, size: 200_000 },
      input: Money.USDPerMillionTokens.make(6),
      output: Money.USDPerMillionTokens.make(22.5),
      cache: { read: Money.USDPerMillionTokens.make(0.6), write: Money.USDPerMillionTokens.make(7.5) },
    },
  ]
  for (const contextTokens of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const recorded = SessionUsage.record(
      new Usage({ nonCachedInputTokens: 40_000, cacheReadInputTokens: 200_000, outputTokens: 1_000, contextTokens }),
      tiered,
    )
    expect(recorded.tokens).toEqual({ input: 40_000, output: 1_000, reasoning: 0, cache: { read: 200_000, write: 0 } })
    // Billed prompt is 240k, so the >200k tier applies as if contextTokens were absent.
    expect(recorded.cost).toBeCloseTo(0.3825, 10)
    expect(recorded.costKnown).toBe(true)
  }
})

test("unpriced usage records costKnown=false, distinct from a reported or catalog zero (#3212)", () => {
  const unknown = SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000 }), [])
  expect(unknown.cost).toBe(Money.USD.zero)
  expect(unknown.costKnown).toBe(false)
  expect(SessionUsage.knownCost([], unknown.tokens)).toBeUndefined()
  const priced = SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000 }), costs)
  expect(priced.costKnown).toBe(true)
  // Aggregation stays unknown if any part is unpriced.
  expect(SessionUsage.add(priced, unknown).costKnown).toBe(false)
  expect(SessionUsage.add(priced, priced).costKnown).toBe(true)
})

test("cache savings keep unpriced usage unknown and priced zero reads known (#3212)", () => {
  const usage = { input: 0, output: 0, reasoning: 0, cache: { read: 1_000_000, write: 0 } }
  expect(SessionUsage.knownCacheSavings([], usage)).toBeUndefined()
  expect(SessionUsage.calculateCacheSavings([], usage)).toBe(Money.USD.zero)
  expect(SessionUsage.knownCacheSavings(costs, usage)).toBe(Money.USD.make(1))
  expect(SessionUsage.knownCacheSavings(costs, { ...usage, cache: { read: 0, write: 0 } })).toBe(Money.USD.zero)
})

test("overflowing catalog totals are unknown, not a thrown defect (#3212)", () => {
  const huge = { input: Number.MAX_VALUE, output: 0, reasoning: 0, cache: { read: Number.MAX_VALUE, write: 0 } }
  const hugeRate = [
    {
      input: Money.USDPerMillionTokens.make(Number.MAX_VALUE),
      output: Money.USDPerMillionTokens.zero,
      cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
    },
  ]
  expect(SessionUsage.knownCost(hugeRate, huge)).toBeUndefined()
  expect(SessionUsage.knownCacheSavings(hugeRate, huge)).toBeUndefined()
  const recorded = SessionUsage.record(new Usage({ nonCachedInputTokens: Number.MAX_VALUE }), hugeRate)
  expect(recorded.cost).toBe(Money.USD.zero)
  expect(recorded.costKnown).toBe(false)
})

test("negative catalog prices are unknown, not negative spend or known savings (#3212)", () => {
  const negative = [
    {
      input: Money.USDPerMillionTokens.make(-1),
      output: Money.USDPerMillionTokens.make(2),
      cache: { read: Money.USDPerMillionTokens.make(-0.5), write: Money.USDPerMillionTokens.zero },
    },
  ]
  const usage = { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 1_000_000, write: 0 } }
  expect(SessionUsage.knownCost(negative, usage)).toBeUndefined()
  expect(SessionUsage.knownCacheSavings(negative, usage)).toBeUndefined()
  // The attempt ledger must not turn the same unpriced usage into a known zero.
  expect(
    SessionUsage.ledgerCost(new Usage({ nonCachedInputTokens: 1_000_000, outputTokens: 0 }), negative),
  ).toBeUndefined()
  const recorded = SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000 }), negative)
  expect(recorded.cost).toBe(Money.USD.zero)
  expect(recorded.costKnown).toBe(false)
  // A negative rate for a bucket with no tokens does not poison a priced total.
  expect(SessionUsage.knownCost(negative, { ...usage, input: 0, cache: { read: 0, write: 0 } })).toBe(Money.USD.zero)
})

test("aggregating costs past the finite range is unknown, not a thrown defect (#3212)", () => {
  const huge = SessionUsage.record(new Usage({ cost: { usd: Number.MAX_VALUE, source: "provider" } }), [])
  const summed = SessionUsage.add(huge, huge)
  expect(summed.cost).toBe(Money.USD.zero)
  expect(summed.costKnown).toBe(false)
})

test("a malformed context-tier threshold never selects the tier (#3212)", () => {
  for (const size of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const tiered = [
      ...costs,
      {
        tier: { type: "context" as const, size },
        input: Money.USDPerMillionTokens.make(100),
        output: Money.USDPerMillionTokens.zero,
        cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
      },
    ]
    // Standard tier applies: a million input tokens at $1/Mtok, not the $100 tier.
    expect(SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000, outputTokens: 0 }), tiered).cost).toBe(
      Money.USD.make(1),
    )
  }
})

test("negative or non-finite token buckets are unknown, not negative spend (#3212)", () => {
  const usage = { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 1_000_000, write: 0 } }
  for (const bad of [-1_000_000, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(SessionUsage.knownCost(costs, { ...usage, input: bad })).toBeUndefined()
    expect(SessionUsage.knownCost(costs, { ...usage, cache: { read: bad, write: 0 } })).toBeUndefined()
    expect(SessionUsage.knownCacheSavings(costs, { ...usage, cache: { read: bad, write: 0 } })).toBeUndefined()
  }
  // Buckets must not cancel into a known zero either.
  expect(SessionUsage.knownCost(costs, { ...usage, output: 1_000_000, reasoning: -1_000_000 })).toBeUndefined()
  expect(SessionUsage.knownCost(costs, usage)).toBe(Money.USD.make(1))
})
