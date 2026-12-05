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

/** A stable-key member in a resolved canonical pool tier. */
export type EffortOverlayMember<T> = {
  readonly member: string
  readonly value: T
  readonly native: EffortRung
}

export type EffortOverlayOperation<T> =
  | { readonly op: "set"; readonly member: string; readonly native: EffortRung; readonly priority: number; readonly source: string }
  | {
      readonly op: "add"
      readonly member: string
      readonly value: T
      readonly native: EffortRung
      readonly position: string
      readonly priority: number
      readonly source: string
    }
  | { readonly op: "remove"; readonly member: string; readonly priority: number; readonly source: string }
  | {
      readonly op: "replace"
      readonly members: readonly EffortOverlayMember<T>[]
      readonly priority: number
      readonly source: string
    }
  | {
      readonly op: "replace-effort"
      readonly member: string
      readonly native: EffortRung
      readonly priority: number
      readonly source: string
    }

export type EffortTierReference = {
  readonly sourcePool: string
  readonly sourceTier: EffortTier
  readonly position: string
  readonly priority: number
  readonly source: string
  readonly provenance: string
  readonly evidenceDate: string
  readonly supportedAxes: readonly ("quality" | "cost" | "speed")[]
  readonly qualityBand: { readonly status: "proposed" | "measured"; readonly value: string }
  readonly sourceMeasurements?: Readonly<Record<string, number>>
  readonly sampleCount?: number
}

export type EffortOverlayTier<T> = {
  readonly operations?: readonly EffortOverlayOperation<T>[]
  readonly references?: readonly EffortTierReference[]
}

/** Medium is the compatibility base. An absent low/high overlay inherits it exactly. */
export type EffortOverlayPool<T> = {
  readonly medium: readonly EffortOverlayMember<T>[]
  readonly low?: EffortOverlayTier<T>
  readonly high?: EffortOverlayTier<T>
}

export type EffortOverlayReferenceResult = {
  readonly destinationPool: string
  readonly destinationTier: EffortTier
  readonly reference: EffortTierReference
  readonly outcome: "proposed" | "imported" | "cycle-skipped" | "invalid"
  readonly importedMembers: readonly string[]
}

export type EffortOverlayCycleSkipped = {
  readonly pool: string
  readonly tier: EffortTier
  readonly path: readonly string[]
}

export type EffortOverlayError = {
  readonly pool: string
  readonly tier: EffortTier
  readonly message: string
}

export type EffortOverlayTierResult<T> = {
  readonly tier: EffortTier
  readonly origin: "medium" | "inherited-medium" | "overlay" | "cycle-skipped" | "invalid"
  readonly members: readonly EffortOverlayMember<T>[]
  readonly references: readonly EffortOverlayReferenceResult[]
}

export type EffortOverlayPoolResult<T> = {
  readonly tiers: Readonly<Record<EffortTier, EffortOverlayTierResult<T>>>
}

export type EffortOverlayResolution<T> = {
  readonly pools: ReadonlyMap<string, EffortOverlayPoolResult<T>>
  readonly errors: readonly EffortOverlayError[]
  readonly cycleSkipped: readonly EffortOverlayCycleSkipped[]
  readonly invalidPools: ReadonlySet<string>
}

/**
 * Resolve keyed tier operations and evidence-bearing cross-pool references. Higher numeric
 * priorities are applied first; lower numeric values therefore win. Member order comes only
 * from the medium list, explicit positions, or a complete replacement list.
 */
export function resolveEffortOverlays<T>(pools: ReadonlyMap<string, EffortOverlayPool<T>>): EffortOverlayResolution<T> {
  const errors: EffortOverlayError[] = []
  const cycleSkipped: EffortOverlayCycleSkipped[] = []
  const cache = new Map<string, EffortOverlayTierResult<T>>()
  const resolving: string[] = []
  const resolvedPools = new Map<string, EffortOverlayPoolResult<T>>()
  const addError = (pool: string, tier: EffortTier, message: string) => {
    if (!errors.some((item) => item.pool === pool && item.tier === tier && item.message === message))
      errors.push({ pool, tier, message })
  }
  const findPool = (name: string, owner: string, tier: EffortTier) => {
    if (pools.has(name)) return name
    const matches = [...pools.keys()].filter((candidate) => candidate.toLowerCase() === name.toLowerCase())
    if (matches.length === 1) return matches[0]
    addError(
      owner,
      tier,
      matches.length === 0
        ? "cross-pool reference names an unknown pool " + JSON.stringify(name)
        : "cross-pool reference is ambiguous: " + JSON.stringify(name) + " matches " + matches.join(", "),
    )
    return undefined
  }
  const position = (value: string) => {
    if (value === "first" || value === "last") return { kind: value } as const
    const match = /^(before|after):(.+)$/.exec(value)
    if (!match || match[2] === "") return undefined
    return { kind: match[1] as "before" | "after", anchor: match[2]! } as const
  }
  const insert = (
    order: readonly string[],
    members: readonly EffortOverlayMember<T>[],
    at: string,
    pool: string,
    tier: EffortTier,
  ) => {
    const where = position(at)
    if (!where) {
      addError(pool, tier, "invalid stable insertion position " + JSON.stringify(at))
      return undefined
    }
    const keys = members.map((member) => member.member)
    if (new Set(keys).size !== keys.length) {
      addError(pool, tier, "insertion contains duplicate member keys")
      return undefined
    }
    if (where.kind === "first") return [...keys, ...order]
    if (where.kind === "last") return [...order, ...keys]
    const anchor = order.indexOf("anchor" in where ? where.anchor : "")
    if (anchor < 0) {
      addError(pool, tier, "insertion anchor " + JSON.stringify(where.anchor) + " is missing")
      return undefined
    }
    const index = where.kind === "before" ? anchor : anchor + 1
    return [...order.slice(0, index), ...keys, ...order.slice(index)]
  }
  const sameNative = (left: EffortRung, right: EffortRung) => JSON.stringify(left) === JSON.stringify(right)
  const resolveTier = (name: string, tier: EffortTier): EffortOverlayTierResult<T> => {
    const node = name + "#" + tier
    const cached = cache.get(node)
    if (cached) return cached
    const cycleAt = resolving.indexOf(node)
    if (cycleAt >= 0) {
      const path = [...resolving.slice(cycleAt), node]
      cycleSkipped.push({ pool: name, tier, path })
      addError(name, tier, "cross-pool tier cycle: " + path.join(" -> "))
      return { tier, origin: "cycle-skipped", members: [], references: [] }
    }
    const pool = pools.get(name)
    if (!pool) return { tier, origin: "invalid", members: [], references: [] }
    resolving.push(node)
    if (tier === "medium") {
      const seen = new Set<string>()
      const members: EffortOverlayMember<T>[] = []
      for (const member of pool.medium) {
        if (seen.has(member.member)) {
          addError(name, tier, "duplicate medium member key " + JSON.stringify(member.member))
          continue
        }
        seen.add(member.member)
        members.push(member)
      }
      if (!members.some((member) => member.native !== false))
        addError(name, tier, "medium tier has no supported members")
      const invalid = errors.some((error) => error.pool === name && error.tier === tier)
      const result: EffortOverlayTierResult<T> = {
        tier,
        origin: invalid ? "invalid" : "medium",
        members: invalid ? [] : members,
        references: [],
      }
      resolving.pop()
      cache.set(node, result)
      return result
    }
    const overlay = pool[tier]
    const medium = resolveTier(name, "medium")
    if (medium.origin === "invalid" || medium.origin === "cycle-skipped") {
      addError(name, tier, "medium baseline is invalid")
      const result: EffortOverlayTierResult<T> = { tier, origin: "invalid", members: [], references: [] }
      resolving.pop()
      cache.set(node, result)
      return result
    }
    if (overlay === undefined) {
      const result: EffortOverlayTierResult<T> = {
        tier,
        origin: "inherited-medium",
        members: medium.members.map((member) => ({ ...member })),
        references: [],
      }
      if (!result.members.some((member) => member.native !== false))
        addError(name, tier, tier + " tier inherits no supported medium members")
      resolving.pop()
      cache.set(node, result)
      return result
    }
    const errorCountAtStart = errors.length
    const operations = overlay.operations ?? []
    const references = overlay.references ?? []
    const signatures = new Map<string, string>()
    const replacePriorities = new Set<number>()
    for (const operation of operations) {
      if (!Number.isSafeInteger(operation.priority) || operation.priority < 1)
        addError(name, tier, "operation priority must be a positive safe integer")
      if (operation.source.trim() === "") addError(name, tier, "operation source must not be empty")
      if (operation.op === "replace") {
        if (replacePriorities.has(operation.priority))
          addError(name, tier, "multiple replace operations at the same priority conflict")
        replacePriorities.add(operation.priority)
        const keys = operation.members.map((member) => member.member)
        if (new Set(keys).size !== keys.length) addError(name, tier, "replace contains duplicate member keys")
        const signature = "replace:" + JSON.stringify(operation.members.map((member) => [member.member, member.native]))
        const groupKey = String(operation.priority) + ":*"
        const prior = signatures.get(groupKey)
        if (prior !== undefined && prior !== signature) addError(name, tier, "equal-priority replace operations conflict")
        signatures.set(groupKey, signature)
        continue
      }
      const signature =
        operation.op === "set" || operation.op === "replace-effort"
          ? "native:" + JSON.stringify(operation.native)
          : operation.op === "remove"
            ? "remove"
            : "add:" + operation.position + ":" + JSON.stringify(operation.native)
      const groupKey = String(operation.priority) + ":" + operation.member
      const prior = signatures.get(groupKey)
      if (prior !== undefined && prior !== signature)
        addError(name, tier, "equal-priority operations conflict for " + JSON.stringify(operation.member))
      if (prior === signature && operation.op === "add")
        addError(name, tier, "duplicate add for member " + JSON.stringify(operation.member))
      signatures.set(groupKey, signature)
    }
    for (const reference of references) {
      if (!Number.isSafeInteger(reference.priority) || reference.priority < 1)
        addError(name, tier, "reference priority must be a positive safe integer")
      if (reference.source.trim() === "") addError(name, tier, "reference source must not be empty")
      if (reference.qualityBand.status === "measured") {
        if (reference.supportedAxes.length === 0)
          addError(name, tier, "measured reference must name at least one supported axis")
        if (reference.sourceMeasurements === undefined || Object.keys(reference.sourceMeasurements).length === 0)
          addError(name, tier, "measured reference must include source measurements")
      }
    }
    if (replacePriorities.size > 0) {
      const replacePriority = [...replacePriorities][0]
      if (operations.some((operation) => operation.priority === replacePriority && operation.op !== "replace"))
        addError(name, tier, "replace conflicts with another operation at the same priority")
      if (references.some((reference) => reference.priority === replacePriority))
        addError(name, tier, "replace conflicts with a cross-pool reference at the same priority")
    }
    const state = new Map<string, EffortOverlayMember<T>>()
    const order: string[] = []
    const known = new Set<string>()
    const tombstones = new Map<string, number>()
    const native = new Map<string, { value: EffortRung; priority: number; source: string }>()
    for (const member of medium.members) {
      state.set(member.member, member)
      order.push(member.member)
      known.add(member.member)
      native.set(member.member, { value: member.native, priority: Number.POSITIVE_INFINITY, source: "medium" })
    }
    for (const operation of operations) {
      if (operation.op === "add") known.add(operation.member)
      if (operation.op === "replace") operation.members.forEach((member) => known.add(member.member))
    }
    const putNative = (member: string, value: EffortRung, priority: number, source: string) => {
      const prior = native.get(member)
      if (prior === undefined || priority < prior.priority) {
        native.set(member, { value, priority, source })
        return
      }
      if (priority === prior.priority && !sameNative(prior.value, value))
        addError(name, tier, "equal-priority native mappings conflict for " + JSON.stringify(member))
    }
    type Action =
      | { readonly kind: "operation"; readonly priority: number; readonly operation: EffortOverlayOperation<T> }
      | { readonly kind: "reference"; readonly priority: number; readonly reference: EffortTierReference }
    const actions: Action[] = [
      ...operations.map((operation) => ({ kind: "operation" as const, priority: operation.priority, operation })),
      ...references.map((reference) => ({ kind: "reference" as const, priority: reference.priority, reference })),
    ].sort((left, right) => {
      if (left.priority !== right.priority) return right.priority - left.priority
      const leftKey =
        left.kind === "operation"
          ? left.operation.op + ":" + (left.operation.op === "replace" ? "*" : left.operation.member) + ":" + left.operation.source
          : "reference:" + left.reference.sourcePool + "#" + left.reference.sourceTier + ":" + left.reference.source
      const rightKey =
        right.kind === "operation"
          ? right.operation.op + ":" + (right.operation.op === "replace" ? "*" : right.operation.member) + ":" + right.operation.source
          : "reference:" + right.reference.sourcePool + "#" + right.reference.sourceTier + ":" + right.reference.source
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
    })
    const referenceResults: EffortOverlayReferenceResult[] = []
    for (const action of actions) {
      if (action.kind === "reference") {
        // Proposed references are evidence metadata only. They remain visible in the
        // result, but they must not resolve or import a source tier (which could
        // otherwise create a false dependency or cycle through an unverified claim).
        if (action.reference.qualityBand.status !== "measured") {
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: "proposed",
            importedMembers: [],
          })
          continue
        }
        const source = findPool(action.reference.sourcePool, name, tier)
        if (source === undefined) {
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: "invalid",
            importedMembers: [],
          })
          continue
        }
        const sourceResult = resolveTier(source, action.reference.sourceTier)
        if (sourceResult.origin === "cycle-skipped" || sourceResult.origin === "invalid") {
          addError(name, tier, "cross-pool reference could not resolve " + source + "#" + action.reference.sourceTier)
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: sourceResult.origin === "cycle-skipped" ? "cycle-skipped" : "invalid",
            importedMembers: [],
          })
          continue
        }
        if (action.reference.sourceMeasurements === undefined || Object.keys(action.reference.sourceMeasurements).length === 0) {
          addError(name, tier, "measured cross-pool reference has no source measurements")
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: "invalid",
            importedMembers: [],
          })
          continue
        }
        const incoming = sourceResult.members.filter((member) => !state.has(member.member))
        const duplicateConflict = sourceResult.members.some((member) => {
          const prior = native.get(member.member)
          if (prior?.priority !== action.reference.priority || sameNative(prior.value, member.native)) return false
          addError(name, tier, "equal-priority cross-pool native mappings conflict for " + JSON.stringify(member.member))
          return true
        })
        const conflicting = incoming.filter((member) => {
          const samePriority = signatures.get(String(action.reference.priority) + ":" + member.member)
          if (samePriority === "remove") {
            addError(name, tier, "equal-priority remove conflicts with cross-pool reference for " + JSON.stringify(member.member))
            return true
          }
          if (samePriority?.startsWith("add:")) {
            addError(name, tier, "equal-priority add duplicates cross-pool member " + JSON.stringify(member.member))
            return true
          }
          return false
        })
        if (duplicateConflict || conflicting.length > 0) {
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: "invalid",
            importedMembers: [],
          })
          continue
        }
        if (sourceResult.members.length === 0) {
          addError(name, tier, "measured cross-pool reference resolves to an empty tier")
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: "invalid",
            importedMembers: [],
          })
          continue
        }
        const nextOrder = insert(order, incoming, action.reference.position, name, tier)
        if (incoming.length > 0 && nextOrder === undefined) {
          referenceResults.push({
            destinationPool: name,
            destinationTier: tier,
            reference: action.reference,
            outcome: "invalid",
            importedMembers: [],
          })
          continue
        }
        if (nextOrder !== undefined) order.splice(0, order.length, ...nextOrder)
        for (const member of incoming) {
          state.set(member.member, member)
          known.add(member.member)
          tombstones.delete(member.member)
          putNative(member.member, member.native, action.reference.priority, action.reference.source)
        }
        referenceResults.push({
          destinationPool: name,
          destinationTier: tier,
          reference: action.reference,
          outcome: "imported",
          importedMembers: incoming.map((member) => member.member),
        })
        continue
      }
      const operation = action.operation
      if (operation.op === "set" || operation.op === "replace-effort") {
        putNative(operation.member, operation.native, operation.priority, operation.source)
        continue
      }
      if (operation.op === "remove") {
        if (state.has(operation.member)) {
          state.delete(operation.member)
          order.splice(order.indexOf(operation.member), 1)
        }
        tombstones.set(operation.member, Math.min(tombstones.get(operation.member) ?? Number.POSITIVE_INFINITY, operation.priority))
        continue
      }
      if (operation.op === "replace") {
        const memberKeys = operation.members.map((member) => member.member)
        if (new Set(memberKeys).size !== memberKeys.length) {
          addError(name, tier, "replace contains duplicate member keys")
          continue
        }
        for (const member of order) {
          if (!memberKeys.includes(member))
            tombstones.set(member, Math.min(tombstones.get(member) ?? Number.POSITIVE_INFINITY, operation.priority))
        }
        state.clear()
        order.splice(0, order.length, ...memberKeys)
        for (const member of operation.members) {
          state.set(member.member, member)
          known.add(member.member)
          tombstones.delete(member.member)
          putNative(member.member, member.native, operation.priority, operation.source)
        }
        continue
      }
      const tombstonePriority = tombstones.get(operation.member)
      if (tombstonePriority !== undefined && operation.priority > tombstonePriority) continue
      if (state.has(operation.member)) {
        addError(name, tier, "add duplicates existing member " + JSON.stringify(operation.member))
        continue
      }
      const member = { member: operation.member, value: operation.value, native: operation.native }
      const nextOrder = insert(order, [member], operation.position, name, tier)
      if (nextOrder === undefined) continue
      order.splice(0, order.length, ...nextOrder)
      state.set(member.member, member)
      known.add(member.member)
      tombstones.delete(member.member)
      putNative(member.member, member.native, operation.priority, operation.source)
    }
    // Actions are applied by priority, but expose reference records in the order
    // they were declared so consumers see a stable, user-authored candidate list.
    referenceResults.sort((left, right) => references.indexOf(left.reference) - references.indexOf(right.reference))
    for (const operation of operations) {
      if ((operation.op === "set" || operation.op === "replace-effort" || operation.op === "remove") && !known.has(operation.member))
        addError(name, tier, operation.op + " names unknown member " + JSON.stringify(operation.member))
    }
    const members = order.flatMap((member) => {
      const current = state.get(member)
      if (!current) return []
      const chosen = native.get(member)?.value ?? current.native
      return [{ ...current, native: chosen }]
    })
    if (!members.some((member) => member.native !== false))
      addError(name, tier, tier + " tier resolves to no supported members")
    const invalid = errors.slice(errorCountAtStart).some((error) => error.pool === name && error.tier === tier)
    const result: EffortOverlayTierResult<T> = {
      tier,
      origin: invalid ? "invalid" : "overlay",
      members: invalid ? [] : members,
      references: referenceResults,
    }
    resolving.pop()
    cache.set(node, result)
    return result
  }
  for (const name of pools.keys()) {
    resolvedPools.set(name, {
      tiers: {
        low: resolveTier(name, "low"),
        medium: resolveTier(name, "medium"),
        high: resolveTier(name, "high"),
      },
    })
  }
  const invalidPools = new Set(errors.map((error) => error.pool))
  return { pools: resolvedPools, errors, cycleSkipped, invalidPools }
}
