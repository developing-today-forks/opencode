export * as CopilotPricing from "./pricing.js"

import { Money } from "@opencode/schema/money"
import type { Model } from "@opencode/schema/model"

// Published Copilot reference prices, USD/1M, checked 2026-12-14:
// https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
// The /models response omits cache-write and long-context fields on some
// accounts. These are catalog estimates, not plan deductions or invoices.
// Copilot does not publish a separate 1h write rate here; do not infer one from
// a configured TTL. A finite provider-reported Usage.cost still wins at runtime.
type Rate = readonly [input: number, read: number, write: number, output: number, above?: number]
const listed: Readonly<Record<string, ReadonlyArray<Rate>>> = {
  "claude-opus-5.5": [[4, 0.2, 5, 20]],
  "claude-sonnet-5.5": [[2, 0.1, 2.5, 10]],
  "claude-haiku-5.5": [
    [0.1, 0.01, 0.125, 0.5],
    [0.5, 0.05, 0.625, 2.5, 100_000],
  ],
  "gpt-6-luna": [
    [0.1, 0.01, 0.125, 0.5],
    [0.2, 0.02, 0.25, 0.75, 272_000],
  ],
  "gpt-6.1-terra": [
    [1, 0.05, 1.25, 5],
    [2, 0.1, 2.5, 7.5, 272_000],
  ],
  "gpt-6.1-sol": [
    [2, 0.1, 2.5, 10],
    [4, 0.2, 5, 15, 272_000],
  ],
}

export const get = (model: string): Model.Info["cost"] | undefined => {
  if (!Object.hasOwn(listed, model)) return
  return listed[model]?.map(([input, read, write, output, threshold]) => ({
    input: Money.USDPerMillionTokens.make(input),
    output: Money.USDPerMillionTokens.make(output),
    cache: { read: Money.USDPerMillionTokens.make(read), write: Money.USDPerMillionTokens.make(write) },
    ...(threshold === undefined ? {} : { tier: { type: "context" as const, size: threshold } }),
  }))
}
