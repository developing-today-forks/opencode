export * as SessionUsage from "./usage.js"

import { Usage } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import type { TokenUsage } from "@opencode/schema/token-usage"
import type { Model } from "@opencode/schema/model"

const finite = (value: number) => (Number.isFinite(value) ? value : 0)
// A price that is negative or non-finite is not a price: usage in that bucket is
// unpriced (unknown), never negative spend or a known zero (#3212). A bucket with
// no tokens needs no price, so its rate cannot make the total unknown.
const priced = (value: number, tokens: number) => tokens === 0 || (Number.isFinite(value) && value >= 0)
const safe = (value: number | undefined) => Math.max(0, finite(value ?? 0))

export const tokens = (usage: Usage | undefined): TokenUsage.Info => ({
  input: safe(usage?.nonCachedInputTokens),
  output: safe(usage && Usage.visibleOutputTokens(usage)),
  reasoning: safe(usage?.reasoningTokens),
  cache: {
    read: safe(usage?.cacheReadInputTokens),
    write: safe(usage?.cacheWriteInputTokens),
  },
})

// A context size that is negative or non-finite is not a size: it must not
// zero the recorded tokens or select the smallest tier (#3212).
const validContext = (contextTokens: number | undefined) =>
  contextTokens !== undefined && Number.isFinite(contextTokens) && contextTokens >= 0 ? contextTokens : undefined

const selectCost = (costs: Model.Info["cost"], usage: TokenUsage.Info, contextTokens?: number) => {
  const valid = validContext(contextTokens)
  const context = valid === undefined ? usage.input + usage.cache.read + usage.cache.write : valid
  const tier = costs
    // A tier threshold that is negative or non-finite is not a threshold: a
    // negative size would select the tier for every context, however small.
    .filter(
      (cost) =>
        cost.tier?.type === "context" &&
        Number.isFinite(cost.tier.size) &&
        cost.tier.size >= 0 &&
        context > cost.tier.size,
    )
    .toSorted((a, b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0]
  return tier ?? costs.find((cost) => cost.tier === undefined)
}

// Catalog pricing is the fallback for endpoints that don't report what they charged (`Usage.cost`).
/** Catalog cost, or undefined when no price applies: unknown is not a known zero (#3212). */
export function knownCost(costs: Model.Info["cost"], usage: TokenUsage.Info, contextTokens?: number) {
  // A negative or non-finite token bucket is not usage: pricing it would
  // record negative spend (or let buckets cancel into a known zero), so the
  // total is unknown. record() sanitizes its own buckets; direct legacy
  // consumers of knownCost may not (#3212).
  if (
    ![usage.input, usage.output, usage.reasoning, usage.cache.read, usage.cache.write].every(
      (bucket) => Number.isFinite(bucket) && bucket >= 0,
    )
  )
    return undefined
  const cost = selectCost(costs, usage, contextTokens)
  if (!cost) return undefined
  if (
    !priced(cost.input, usage.input) ||
    !priced(cost.output, usage.output + usage.reasoning) ||
    !priced(cost.cache.read, usage.cache.read) ||
    !priced(cost.cache.write, usage.cache.write)
  )
    return undefined
  const total =
    (usage.input * finite(cost.input) +
      (usage.output + usage.reasoning) * finite(cost.output) +
      usage.cache.read * finite(cost.cache.read) +
      usage.cache.write * finite(cost.cache.write)) /
    1_000_000
  // Absurd token counts or rates can overflow to Infinity, which Money.USD
  // refuses: an unrepresentable total is unknown, never a thrown defect (#3212).
  return Number.isFinite(total) ? Money.USD.make(total) : undefined
}

/** Legacy numeric cost: an unpriced model reads as zero. Prefer knownCost where unknown matters. */
export function calculateCost(costs: Model.Info["cost"], usage: TokenUsage.Info, contextTokens?: number) {
  return knownCost(costs, usage, contextTokens) ?? Money.USD.zero
}

/**
 * What prompt caching saved on this usage: the counterfactual cost of the cache-read tokens at the
 * full input price minus what they actually cost at the cache-read price, using the same catalog
 * tier selection as `calculateCost`. Undefined when no price applies: unknown savings are not a
 * known zero (#3212). A priced model with no cache reads is a known zero.
 */
export function knownCacheSavings(costs: Model.Info["cost"], usage: TokenUsage.Info) {
  // Negative or non-finite cache reads are not usage: their "savings" would
  // be a known negative amount, so savings are unknown instead (#3212).
  if (!Number.isFinite(usage.cache.read) || usage.cache.read < 0) return undefined
  const cost = selectCost(costs, usage)
  if (!cost) return undefined
  if (!priced(cost.input, usage.cache.read) || !priced(cost.cache.read, usage.cache.read)) return undefined
  const savings = (usage.cache.read * (finite(cost.input) - finite(cost.cache.read))) / 1_000_000
  return Number.isFinite(savings) ? Money.USD.make(savings) : undefined
}

/** Legacy numeric cache savings: an unpriced model reads as zero. Prefer knownCacheSavings. */
export function calculateCacheSavings(costs: Model.Info["cost"], usage: TokenUsage.Info) {
  return knownCacheSavings(costs, usage) ?? Money.USD.zero
}

export type Recorded = {
  readonly tokens: TokenUsage.Info
  readonly cost: Money.USD
  /** False when neither the endpoint nor the catalog priced this usage: cost is a placeholder zero. */
  readonly costKnown: boolean
}

/**
 * A reported cost is authoritative only when the provider charged it (not an estimate) and it is finite and
 * non-negative, mirroring the `billedAmount` rule on network ingress. `Usage.cost.usd` is a plain `Schema.Number`,
 * so it can carry NaN/±Infinity (which `Money.USD.make` throws on) or a negative amount; callers fall back — to
 * catalog pricing in `record`, to omitting the cost on the decision path — instead.
 */
export const reportedCost = (usage: Pick<Usage, "cost"> | undefined): Money.USD | undefined =>
  usage?.cost?.source === "provider" && Number.isFinite(usage.cost.usd) && usage.cost.usd >= 0
    ? Money.USD.make(usage.cost.usd)
    : undefined

const contextSizedTokens = (billed: TokenUsage.Info, contextTokens: number | undefined): TokenUsage.Info => {
  const prompt = billed.input + billed.cache.read + billed.cache.write
  if (contextTokens === undefined || contextTokens === prompt) return billed
  if (contextTokens > prompt) return { ...billed, input: billed.input + (contextTokens - prompt) }
  const ratio = contextTokens / prompt
  const read = Math.round(billed.cache.read * ratio)
  const write = Math.min(contextTokens - read, Math.round(billed.cache.write * ratio))
  return {
    ...billed,
    input: Math.max(0, contextTokens - read - write),
    cache: { read, write },
  }
}

export const record = (usage: Usage | undefined, costs: Model.Info["cost"]): Recorded => {
  const billed = tokens(usage)
  const contextTokens = validContext(usage?.contextTokens)
  // What an endpoint says it charged beats the catalog, which can't see its peak pricing, subscriptions or routing.
  // A reported zero is authoritative. A non-finite or negative reported cost falls back to the catalog.
  const cost = reportedCost(usage) ?? knownCost(costs, billed, contextTokens)
  return {
    tokens: contextSizedTokens(billed, contextTokens),
    cost: cost ?? Money.USD.zero,
    costKnown: cost !== undefined,
  }
}

/** Whether any token bucket was reported, including an explicit measured zero. */
export const hasTokens = (usage: Usage | undefined): usage is Usage =>
  usage !== undefined &&
  [
    usage.nonCachedInputTokens,
    usage.cacheReadInputTokens,
    usage.cacheWriteInputTokens,
    usage.outputTokens,
    usage.reasoningTokens,
  ].some((value) => value !== undefined)

/** Cost for an attempt ledger. Missing usage/pricing is unknown, not free. */
export const ledgerCost = (usage: Usage | undefined, costs: Model.Info["cost"]): Money.USD | undefined => {
  const reported = reportedCost(usage)
  if (reported !== undefined) return reported
  // Output-only usage cannot establish the fresh-input charge. A measured zero
  // is evidence; an omitted bucket is not. Reported USD above needs no tokens.
  if (!hasTokens(usage) || usage.nonCachedInputTokens === undefined) return
  const billed = tokens(usage)
  const context = validContext(usage.contextTokens)
  const rate = selectCost(costs, billed, context)
  // A priced output bucket needs the inclusive output count. An absent total
  // on a partial response is not evidence that nothing was generated.
  if (!rate || (rate.output !== 0 && usage.outputTokens === undefined)) return
  // knownCost, not the legacy zero fallback: a negative/non-finite rate for a
  // billed bucket is unknown in the ledger too, never a known zero (#3212).
  return knownCost(costs, billed, context)
}

export const add = (a: Recorded, b: Recorded): Recorded => {
  const total = a.cost + b.cost
  // Two representable costs can sum past the finite range Money.USD accepts:
  // the aggregate is unknown (placeholder zero), never a thrown defect (#3212).
  return {
    cost: Number.isFinite(total) ? Money.USD.make(total) : Money.USD.zero,
    costKnown: a.costKnown && b.costKnown && Number.isFinite(total),
    tokens: {
      input: a.tokens.input + b.tokens.input,
      output: a.tokens.output + b.tokens.output,
      reasoning: a.tokens.reasoning + b.tokens.reasoning,
      cache: {
        read: a.tokens.cache.read + b.tokens.cache.read,
        write: a.tokens.cache.write + b.tokens.cache.write,
      },
    },
  }
}
