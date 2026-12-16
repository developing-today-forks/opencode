export * as SessionContextBudget from "./context-budget.js"

/** A working policy is independent of the provider's physical window and model identity. */
export type Policy = {
  readonly soft: number
  readonly hard: number
  readonly refresh: number
  readonly target: number
  /** Published Copilot whole-input price boundary; absent means not established here. */
  readonly price?: number
  readonly priceException: boolean
}

/** Supplied by authoritative host ownership/lead registries, not inherited display metadata or title text. */
export type Role = {
  readonly lead?: boolean
  readonly programLead?: boolean
  readonly ownWorkChildren?: number
}

/** The API must authorize the actor before supplying this record. A model cannot grant itself this record. */
export type Override = {
  /** Approval binds to the serving provider/model, never a route alias or a sibling model. */
  readonly model: { readonly providerID: string; readonly id: string }
  readonly version: number
  readonly actor: string
  readonly reason: string
  readonly expiresAt: number
  readonly tokens: number
  readonly allowPriceIncrease?: boolean
}

export type Decision = {
  readonly state: "normal" | "soft" | "hard" | "refresh" | "unknown"
  readonly projected?: number
  readonly reason: "working-budget" | "price-boundary" | "measurement-unavailable"
}

const worker: Policy = { soft: 80_000, hard: 90_000, refresh: 100_000, target: 40_000, priceException: false }
const controller: Policy = { soft: 180_000, hard: 200_000, refresh: 200_000, target: 80_000, priceException: false }

/** Exact provider + model versions: GPT-5.6 Luna does NOT share GPT-6 Luna's 272k band. */
const copilot: Readonly<Record<string, Policy>> = {
  "claude-haiku-5.5": {
    soft: 70_000,
    hard: 80_000,
    refresh: 85_000,
    target: 40_000,
    price: 100_000,
    priceException: false,
  },
  "gpt-6-luna": {
    soft: 200_000,
    hard: 230_000,
    refresh: 240_000,
    target: 80_000,
    price: 272_000,
    priceException: false,
  },
  "gpt-6.1-terra": {
    soft: 200_000,
    hard: 230_000,
    refresh: 240_000,
    target: 80_000,
    price: 272_000,
    priceException: false,
  },
  "gpt-6.1-sol": {
    soft: 100_000,
    hard: 130_000,
    refresh: 150_000,
    target: 60_000,
    price: 272_000,
    priceException: false,
  },
  "gpt-5.6-luna": {
    soft: 140_000,
    hard: 160_000,
    refresh: 170_000,
    target: 60_000,
    price: 200_000,
    priceException: false,
  },
}

/** No model switch, alias, session mutation, warning send or compaction is performed by this pure policy. */
export function resolve(input: {
  readonly model: { readonly providerID: string; readonly id: string }
  readonly role?: Role
  readonly override?: Override
  readonly now: number
}): Policy {
  const model = input.model
  const orchestrator =
    input.role?.lead === true || input.role?.programLead === true || (input.role?.ownWorkChildren ?? 0) > 0
  const defaults =
    model.providerID !== "github-copilot"
      ? worker
      : (model.id === "claude-opus-5.5" || model.id === "claude-sonnet-5.5") && orchestrator
        ? controller
        : (copilot[model.id] ?? worker)
  const override = input.override
  if (
    !override ||
    !Number.isFinite(input.now) ||
    override.model.providerID !== model.providerID ||
    override.model.id !== model.id ||
    !Number.isSafeInteger(override.version) ||
    override.version < 1 ||
    !override.actor.trim() ||
    !override.reason.trim() ||
    !Number.isFinite(override.expiresAt) ||
    override.expiresAt <= input.now ||
    !Number.isSafeInteger(override.tokens) ||
    override.tokens < 1
  )
    return defaults

  // A larger working target is not blanket permission to cross a published price line.
  const priceException = defaults.price !== undefined && override.allowPriceIncrease === true
  const refresh =
    defaults.price !== undefined && !priceException ? Math.min(override.tokens, defaults.price - 1) : override.tokens
  return {
    soft: Math.min(Math.floor(refresh * 0.8), refresh),
    hard: Math.min(Math.floor(refresh * 0.9), refresh),
    refresh,
    target: Math.min(defaults.target, Math.floor(refresh * 0.4)),
    ...(defaults.price === undefined ? {} : { price: defaults.price }),
    priceException,
  }
}

/**
 * Projected NEXT input: receipt input+read+write plus only content that will be replayed, unsent results and
 * explicit uncertainty. Do not feed cumulative session tokens here. Output/reasoning are included only when
 * they enter that next input. The runner must finish tools and refresh at a safe boundary, never kill/fail them.
 */
export function decide(input: {
  readonly policy: Policy
  readonly tokens?: number
  readonly additional?: number
  readonly uncertainty?: number
}): Decision {
  const values = [input.tokens, input.additional ?? 0, input.uncertainty ?? 0]
  if (values.some((value) => value === undefined || !Number.isFinite(value) || value < 0)) {
    return { state: "unknown", reason: "measurement-unavailable" }
  }
  const projected = input.tokens! + (input.additional ?? 0) + (input.uncertainty ?? 0)
  if (!Number.isSafeInteger(projected)) return { state: "unknown", reason: "measurement-unavailable" }
  if (!input.policy.priceException && input.policy.price !== undefined && projected >= input.policy.price) {
    return { state: "refresh", projected, reason: "price-boundary" }
  }
  if (projected >= input.policy.refresh) return { state: "refresh", projected, reason: "working-budget" }
  if (projected >= input.policy.hard) return { state: "hard", projected, reason: "working-budget" }
  if (projected >= input.policy.soft) return { state: "soft", projected, reason: "working-budget" }
  return { state: "normal", projected, reason: "working-budget" }
}
