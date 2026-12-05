export * as ModelRouteExpansion from "./model-route-expansion.js"

export const EFFORT_TIERS = ["low", "medium", "high"] as const
export type EffortTier = (typeof EFFORT_TIERS)[number]
export type EffortRung = string | false | { readonly omitted: true }

export type EffortMember = {
  readonly door: string
  readonly model: string
  readonly variants: readonly string[]
  readonly effort: Readonly<Record<EffortTier, EffortRung>>
}

export type UnsupportedEffortMember = {
  readonly _tag: "unsupported-tier"
  readonly door: string
  readonly model: string
  readonly tier: EffortTier
  readonly reason: "explicitly-unsupported" | "native-variant-unavailable"
}

export type EffortTierResolution =
  | {
      readonly _tag: "resolved"
      readonly tier: EffortTier
      readonly members: readonly {
        readonly door: string
        readonly model: string
        readonly nativeVariant: string | undefined
        readonly nativeParameter: "variant" | "omitted"
      }[]
      readonly skipped: readonly UnsupportedEffortMember[]
    }
  | {
      readonly _tag: "unsupported-tier"
      readonly requested: string
      readonly tier?: EffortTier
      readonly reason: "unknown-tier" | "no-supported-members"
      readonly skipped: readonly UnsupportedEffortMember[]
    }

const EFFORT_ALIASES: Readonly<Record<string, EffortTier>> = {
  xhigh: "high",
  max: "high",
  ultra: "high",
  fast: "high",
}

/** Normalize D1's canonical tier names and compatibility aliases. */
export function canonicalEffortTier(requested: string): EffortTier | undefined {
  const normalized = requested.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "").toLowerCase()
  if ((EFFORT_TIERS as readonly string[]).includes(normalized)) return normalized as EffortTier
  return Object.hasOwn(EFFORT_ALIASES, normalized) ? EFFORT_ALIASES[normalized] : undefined
}

/** Resolve a tier against audited per-door/model rung data without inventing a provider variant. */
export function resolveEffortTier(members: readonly EffortMember[], requested: string): EffortTierResolution {
  const tier = canonicalEffortTier(requested)
  if (tier === undefined) return { _tag: "unsupported-tier", requested, reason: "unknown-tier", skipped: [] }

  const supported: Extract<EffortTierResolution, { _tag: "resolved" }>["members"][number][] = []
  const skipped: UnsupportedEffortMember[] = []
  for (const member of members) {
    const native = member.effort[tier]
    if (native === false) {
      skipped.push({
        _tag: "unsupported-tier",
        door: member.door,
        model: member.model,
        tier,
        reason: "explicitly-unsupported",
      })
      continue
    }
    if (typeof native === "object") {
      supported.push({
        door: member.door,
        model: member.model,
        nativeVariant: undefined,
        nativeParameter: "omitted",
      })
      continue
    }
    if (!member.variants.includes(native)) {
      skipped.push({
        _tag: "unsupported-tier",
        door: member.door,
        model: member.model,
        tier,
        reason: "native-variant-unavailable",
      })
      continue
    }
    supported.push({
      door: member.door,
      model: member.model,
      nativeVariant: native,
      nativeParameter: "variant",
    })
  }

  if (supported.length === 0)
    return { _tag: "unsupported-tier", requested, tier, reason: "no-supported-members", skipped }
  return { _tag: "resolved", tier, members: supported, skipped }
}

/**
 * The models a route target pattern represents, shared by the model-routes
 * plugin (which runs the expanded set) and session model governance (which
 * judges it) so the two can never disagree on what a `*` pattern means (#530).
 * A model id without a pattern resolves to itself when the provider's catalog
 * holds it; a pattern matches every catalog model id it covers, in the
 * provider's order.
 */
/**
 * The doors a door-set target (#637) expands over: every provider in the
 * catalog except the routes provider itself and the target's exclusions.
 * Exclusions always win. Shared by the model-routes plugin (which runs the
 * expanded set) and session model governance (which judges it), like
 * `matchingModels`, so the two can never disagree on what a door set means.
 * Providers removed by `disabled_providers` are absent from the catalog
 * already, so they can never contribute a leaf.
 */
export function matchingProviders<K extends string, T>(
  providers: ReadonlyMap<K, ReadonlyMap<string, T>>,
  exclude: readonly string[] = [],
  routesProvider?: string,
): [K, ReadonlyMap<string, T>][] {
  return [...providers].filter(([providerID]) => providerID !== routesProvider && !exclude.includes(providerID))
}

export function matchingModels<T>(pattern: string, models: ReadonlyMap<string, T> | undefined): [string, T][] {
  if (!models) return []
  if (!pattern.includes("*")) {
    const model = models.get(pattern)
    return model ? [[pattern, model] as const] : []
  }
  const matcher = new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  )
  return [...models].filter(([id]) => matcher.test(id))
}
