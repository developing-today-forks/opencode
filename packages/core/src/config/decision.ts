export * as ConfigDecision from "./decision.js"

import type { Decision } from "@opencode/schema/config/experimental"

const DEFAULTS = {
  // D5 §2.4 defaults; Cloudflare stays disabled pending D4 evidence.
  cloudflare: { enabled: false, neurons_per_utc_day: 10_000, paid_neuron_cap: null },
  lean: { delta: 0.05, step: 0.01 },
  fallback_pools: { low: "speed", medium: "workhorse", high: "summit" },
  max_tries: 2,
  max_repairs_per_answer: 1,
} as const

export function withDefaults(config: Decision) {
  return {
    default: config.default,
    default_answers: config.default_answers ?? {},
    cloudflare: { ...DEFAULTS.cloudflare, ...config.cloudflare },
    lean: { ...DEFAULTS.lean, ...config.lean },
    fallback_pools: { ...DEFAULTS.fallback_pools, ...config.fallback_pools },
    max_tries: config.max_tries ?? DEFAULTS.max_tries,
    max_repairs_per_answer: config.max_repairs_per_answer ?? DEFAULTS.max_repairs_per_answer,
  }
}

export function validateRoutes(config: ReturnType<typeof withDefaults>, routeIDs: ReadonlySet<string>) {
  if (config.lean.step > config.lean.delta)
    throw new Error(
      `experimental.decision.lean.step ${config.lean.step} exceeds lean.delta ${config.lean.delta}`,
    )
  if (!routeIDs.has(config.default))
    throw new Error(`experimental.decision.default route ${JSON.stringify(config.default)} does not exist`)
  for (const [tier, route] of Object.entries(config.fallback_pools))
    if (!routeIDs.has(route))
      throw new Error(`experimental.decision.fallback_pools.${tier} route ${JSON.stringify(route)} does not exist`)
}
