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

/**
 * D1-S2: keyed low/high overlays over the medium baseline, complete alternate
 * member lists, and provenance-bearing cross-pool tier references.
 *
 * Medium is the compatibility baseline (D1 §4): a pool's medium members and
 * each member's medium rung mapping are the default layer. A low or high tier
 * with no overlay inherits both and is recorded as `inherited-medium`. An
 * overlay applies keyed operations (D1 §5) over stable member identity — the
 * member key is `door/model` (`ref` plus provider/door), never a list index.
 * Lower numeric priority wins, following NixOS override semantics; a
 * `remove` tombstone prevents a weaker (higher-priority-number) layer from
 * restoring the member. Equal-priority operations that set different values
 * for the same member/tier are a configuration error, as are duplicate
 * member keys, dangling `before:`/`after:` anchors, invalid native variants,
 * and a consumer pool that cannot resolve all three canonical tiers.
 *
 * Cross-pool tier references (D1 §6) are equivalence candidates, not
 * equalities: each records its source pool and canonical tier, provenance,
 * evidence date, supported axes, and a proposed/measured quality band. A
 * no-evidence reference stays `proposed` and never replaces a row the pool
 * already has for the same leaf: contributed members are appended and a
 * leaf key — the exact (provider/door, model, native variant) triple — is
 * contributed at most once. References form a DAG: validation rejects a
 * cycle, and the runtime guard records `cycle-skipped` instead of recursing.
 */

export type EffortProvenance = "observed-current" | "measured" | "extrapolated-from-AA" | "aliased" | "ruled"

export type EffortOverlayMember = {
  readonly member: string
  readonly native: EffortRung
}

export type EffortOverlayOperation =
  | {
      readonly op: "set" | "replace-effort"
      readonly member: string
      readonly native: EffortRung
      readonly priority: number
      readonly provenance?: EffortProvenance
      readonly evidence?: string
    }
  | {
      readonly op: "add"
      readonly member: string
      readonly native: EffortRung
      /** `first`, `last`, `before:<member>`, or `after:<member>` — a stable member anchor, never an index. */
      readonly position: string
      readonly priority: number
      readonly provenance?: EffortProvenance
      readonly evidence?: string
    }
  | {
      readonly op: "remove"
      readonly member: string
      readonly priority: number
      readonly provenance?: EffortProvenance
      readonly evidence?: string
    }
  | {
      readonly op: "replace"
      readonly members: readonly EffortOverlayMember[]
      readonly priority: number
      readonly provenance?: EffortProvenance
      readonly evidence?: string
    }

export type EffortTierReferenceBand = {
  readonly status: "proposed" | "measured"
  readonly quality?: string
  /** Measurement source, preserved verbatim when the band is measured. */
  readonly source?: string
  /** Sample count behind the measurement, preserved verbatim when present. */
  readonly sampleCount?: number
}

export type EffortTierReference = {
  readonly pool: string
  readonly tier: EffortTier
  readonly provenance: EffortProvenance
  readonly evidenceDate: string
  readonly axes: readonly ("quality" | "cost" | "speed")[]
  readonly band: EffortTierReferenceBand
}

export type EffortTierOverlay = {
  readonly operations?: readonly EffortOverlayOperation[]
  /** A complete alternate member list for the tier, used as the tier's members instead of the medium list. */
  readonly members?: readonly EffortOverlayMember[]
  readonly references?: readonly EffortTierReference[]
}

export type EffortPoolConfig = {
  /** The pool's medium members, in configured order: the compatibility baseline every tier starts from. */
  readonly members: readonly EffortMember[]
  readonly overlays?: {
    readonly low?: EffortTierOverlay
    readonly high?: EffortTierOverlay
  }
  /** Variants of members an overlay may `add` or name in a `replace` list but that are not medium members. */
  readonly catalog?: ReadonlyMap<string, readonly string[]>
}

export type EffortMemberOrigin = "medium" | "overlay" | "members" | "reference"

export type ResolvedEffortMember = {
  /** Stable member identity: `door/model`. */
  readonly key: string
  readonly door: string
  readonly model: string
  readonly rung: EffortRung
  readonly nativeVariant: string | undefined
  readonly nativeParameter: "variant" | "omitted"
  readonly origin: EffortMemberOrigin
  readonly provenance?: EffortProvenance
}

export type ResolvedEffortReference = {
  readonly pool: string
  readonly tier: EffortTier
  readonly provenance: EffortProvenance
  readonly evidenceDate: string
  readonly axes: readonly ("quality" | "cost" | "speed")[]
  readonly band: EffortTierReferenceBand
  /** Leaf keys this reference contributed, in order; a leaf already present is never contributed twice. */
  readonly members: readonly string[]
}

export type EffortTierMembers = {
  readonly tier: EffortTier
  readonly source: "medium" | "inherited-medium" | "overlay" | "members"
  readonly members: readonly ResolvedEffortMember[]
  readonly skipped: readonly UnsupportedEffortMember[]
  readonly references: readonly ResolvedEffortReference[]
}

export type EffortConfigError = {
  readonly _tag: "effort-config-error"
  readonly pool: string
  readonly tier?: EffortTier
  readonly message: string
}

export type CycleSkipped = {
  readonly _tag: "cycle-skipped"
  readonly pool: string
  readonly tier: EffortTier
  readonly via: { readonly pool: string; readonly tier: EffortTier }
}

export type EffortPoolResolution = {
  readonly pool: string
  readonly tiers: Readonly<Record<EffortTier, EffortTierMembers>>
  readonly errors: readonly EffortConfigError[]
  readonly skipped: readonly CycleSkipped[]
}

/** Stable member identity: `ref` plus provider/door, never a list index. */
export const effortMemberKey = (member: Pick<EffortMember, "door" | "model">): string =>
  `${member.door}/${member.model}`

/** The exact leaf key of D1 §6: provider/door, model, and exact native variant (or the omitted marker). */
const leafKey = (member: ResolvedEffortMember): string =>
  `${member.key}#${member.nativeVariant ?? "omitted"}`

const splitKey = (key: string): { door: string; model: string } | undefined => {
  const index = key.indexOf("/")
  if (index <= 0 || index === key.length - 1) return undefined
  return { door: key.slice(0, index), model: key.slice(index + 1) }
}

type WorkingMember = {
  key: string
  door: string
  model: string
  variants: readonly string[]
  rung: EffortRung
  origin: EffortMemberOrigin
  provenance?: EffortProvenance
  /** True when the rung was set by an explicit overlay operation or list entry, so an invalid native is an error. */
  explicit: boolean
}

const rungEquals = (left: EffortRung, right: EffortRung): boolean => {
  if (typeof left === "string" || typeof right === "string") return left === right
  if (left === false || right === false) return left === right
  return left.omitted === right.omitted
}

function resolveTierMembers(
  pool: string,
  tier: EffortTier,
  config: EffortPoolConfig,
  pools: ReadonlyMap<string, EffortPoolConfig>,
  visited: ReadonlySet<string>,
  errors: EffortConfigError[],
  skipped: CycleSkipped[],
): EffortTierMembers {
  const fail = (message: string) => errors.push({ _tag: "effort-config-error", pool, tier, message })

  if (tier === "medium") {
    const seen = new Set<string>()
    for (const member of config.members) {
      const key = effortMemberKey(member)
      if (seen.has(key)) fail(`duplicate member key ${key} in the medium member list`)
      seen.add(key)
    }
    return finishTier(pool, tier, "medium", config, config.members.map((member) => ({
      key: effortMemberKey(member),
      door: member.door,
      model: member.model,
      variants: member.variants,
      rung: member.effort.medium,
      origin: "medium" as const,
      explicit: false,
    })), [], errors)
  }

  const overlay = config.overlays?.[tier]
  if (!overlay || ((overlay.operations ?? []).length === 0 && !overlay.members && (overlay.references ?? []).length === 0)) {
    const members = config.members.map((member) => ({
      key: effortMemberKey(member),
      door: member.door,
      model: member.model,
      variants: member.variants,
      rung: member.effort.medium,
      origin: "medium" as const,
      explicit: false,
    }))
    const resolved = finishTier(pool, tier, "inherited-medium", config, members, [], errors)
    return applyReferences(pool, tier, config, overlay, pools, visited, resolved, errors, skipped)
  }

  const operations = overlay.operations ?? []
  const replace = operations
    .filter((op): op is Extract<EffortOverlayOperation, { op: "replace" }> => op.op === "replace")
    .reduce<Extract<EffortOverlayOperation, { op: "replace" }> | undefined>(
      (winner, op) => (winner === undefined || op.priority < winner.priority ? op : winner),
      undefined,
    )

  // Equal-priority operations that set different values for the same member/tier are a configuration error.
  const byMember = new Map<string, Exclude<EffortOverlayOperation, { op: "replace" }>[]>()
  for (const op of operations) {
    if (op.op === "replace") continue
    const list = byMember.get(op.member) ?? []
    list.push(op)
    byMember.set(op.member, list)
  }
  for (const [member, ops] of byMember) {
    const priorities = new Map<number, Exclude<EffortOverlayOperation, { op: "replace" }>[]>()
    for (const op of ops) {
      const list = priorities.get(op.priority) ?? []
      list.push(op)
      priorities.set(op.priority, list)
    }
    for (const [priority, group] of priorities) {
      const natives = new Set<string>()
      let removes = 0
      for (const op of group) {
        if (op.op === "remove") removes += 1
        else natives.add(JSON.stringify(op.native))
      }
      if (natives.size > 1 || (removes > 0 && natives.size > 0))
        fail(
          `conflicting operations at priority ${priority} for member ${member} in tier ${tier}: equal-priority operations set different values`,
        )
    }
  }
  if (replace) {
    for (const op of operations) {
      if (op.op === "replace" || op.priority !== replace.priority) continue
      const listed = replace.members.find((entry) => entry.member === op.member)
      if (op.op === "remove" && listed)
        fail(`conflicting operations at priority ${replace.priority} for member ${op.member} in tier ${tier}: replace lists it and remove deletes it`)
      if (op.op !== "remove" && listed && !rungEquals(listed.native, op.native))
        fail(`conflicting operations at priority ${replace.priority} for member ${op.member} in tier ${tier}: equal-priority operations set different values`)
    }
  }

  // The base list: the winning replace, else the overlay's complete member list, else the medium members.
  let working: WorkingMember[]
  let source: EffortTierMembers["source"]
  const knownVariants = (key: string): readonly string[] | undefined => {
    const medium = config.members.find((member) => effortMemberKey(member) === key)
    return medium ? medium.variants : config.catalog?.get(key)
  }
  const listEntry = (entry: EffortOverlayMember, origin: EffortMemberOrigin): WorkingMember | undefined => {
    const split = splitKey(entry.member)
    if (!split) {
      fail(`member key ${entry.member} is not a door/model reference`)
      return undefined
    }
    return {
      key: entry.member,
      door: split.door,
      model: split.model,
      variants: knownVariants(entry.member) ?? [],
      rung: entry.native,
      origin,
      explicit: true,
    }
  }
  if (replace) {
    source = "overlay"
    const seen = new Set<string>()
    working = []
    for (const entry of replace.members) {
      if (seen.has(entry.member)) fail(`duplicate member key ${entry.member} in replace list for tier ${tier}`)
      seen.add(entry.member)
      const member = listEntry(entry, "overlay")
      if (member) working.push(member)
    }
  } else if (overlay.members) {
    source = "members"
    const seen = new Set<string>()
    working = []
    for (const entry of overlay.members) {
      if (seen.has(entry.member)) fail(`duplicate member key ${entry.member} in members list for tier ${tier}`)
      seen.add(entry.member)
      const member = listEntry(entry, "members")
      if (member) working.push(member)
    }
  } else {
    source = "overlay"
    working = config.members.map((member) => ({
      key: effortMemberKey(member),
      door: member.door,
      model: member.model,
      variants: member.variants,
      rung: member.effort.medium,
      origin: "medium" as const,
      explicit: false,
    }))
  }

  // Operations apply strongest first (lower numeric priority wins); a winning replace discards weaker operations.
  const ceiling = replace ? replace.priority : undefined
  const applicable = operations
    .filter((op) => op.op !== "replace" && (ceiling === undefined || op.priority <= ceiling))
    .sort((left, right) => left.priority - right.priority)
  const tombstones = new Map<string, number>()
  const rungSetAt = new Map<string, number>()
  let applied = false
  for (const op of applicable) {
    if (op.op === "replace") continue
    const tombstone = tombstones.get(op.member)
    if (tombstone !== undefined && tombstone <= op.priority) continue
    if (op.op === "set" || op.op === "replace-effort") {
      if (rungSetAt.has(op.member)) continue
      const entry = working.find((member) => member.key === op.member)
      if (!entry) {
        fail(`${op.op} targets unknown member ${op.member} in tier ${tier}`)
        continue
      }
      entry.rung = op.native
      entry.explicit = true
      if (op.provenance) entry.provenance = op.provenance
      rungSetAt.set(op.member, op.priority)
      applied = true
    } else if (op.op === "remove") {
      const index = working.findIndex((member) => member.key === op.member)
      if (index === -1) {
        fail(`remove targets unknown member ${op.member} in tier ${tier}`)
        continue
      }
      working.splice(index, 1)
      tombstones.set(op.member, op.priority)
      applied = true
    } else if (op.op === "add") {
      if (working.some((member) => member.key === op.member)) {
        fail(`duplicate member key ${op.member}: add names a member already in tier ${tier}`)
        continue
      }
      const split = splitKey(op.member)
      if (!split) {
        fail(`member key ${op.member} is not a door/model reference`)
        continue
      }
      const entry: WorkingMember = {
        key: op.member,
        door: split.door,
        model: split.model,
        variants: knownVariants(op.member) ?? [],
        rung: op.native,
        origin: "overlay",
        explicit: true,
        ...(op.provenance ? { provenance: op.provenance } : {}),
      }
      if (op.position === "first") working.unshift(entry)
      else if (op.position === "last") working.push(entry)
      else if (op.position.startsWith("before:") || op.position.startsWith("after:")) {
        const anchor = op.position.slice(op.position.indexOf(":") + 1)
        const index = working.findIndex((member) => member.key === anchor)
        if (index === -1) {
          fail(`add of ${op.member} in tier ${tier} names dangling anchor ${anchor}`)
          continue
        }
        working.splice(op.position.startsWith("before:") ? index : index + 1, 0, entry)
      } else {
        fail(`add of ${op.member} in tier ${tier} has invalid position ${JSON.stringify(op.position)}`)
        continue
      }
      applied = true
    }
  }
  if (!replace && !overlay.members && !applied && (overlay.references ?? []).length === 0) source = "inherited-medium"

  const resolved = finishTier(pool, tier, source, config, working, [], errors)
  return applyReferences(pool, tier, config, overlay, pools, visited, resolved, errors, skipped)
}

function finishTier(
  pool: string,
  tier: EffortTier,
  source: EffortTierMembers["source"],
  config: EffortPoolConfig,
  working: WorkingMember[],
  references: readonly ResolvedEffortReference[],
  errors: EffortConfigError[],
): EffortTierMembers {
  const members: ResolvedEffortMember[] = []
  const skipped: UnsupportedEffortMember[] = []
  for (const entry of working) {
    if (entry.rung === false) {
      skipped.push({ _tag: "unsupported-tier", door: entry.door, model: entry.model, tier, reason: "explicitly-unsupported" })
      continue
    }
    if (typeof entry.rung === "object") {
      members.push({
        key: entry.key,
        door: entry.door,
        model: entry.model,
        rung: entry.rung,
        nativeVariant: undefined,
        nativeParameter: "omitted",
        origin: entry.origin,
        ...(entry.provenance ? { provenance: entry.provenance } : {}),
      })
      continue
    }
    if (entry.variants.length > 0 && !entry.variants.includes(entry.rung)) {
      if (entry.explicit)
        errors.push({
          _tag: "effort-config-error",
          pool,
          tier,
          message: `invalid native variant ${JSON.stringify(entry.rung)} for member ${entry.key} in tier ${tier}: not one of its variants`,
        })
      skipped.push({
        _tag: "unsupported-tier",
        door: entry.door,
        model: entry.model,
        tier,
        reason: "native-variant-unavailable",
      })
      continue
    }
    members.push({
      key: entry.key,
      door: entry.door,
      model: entry.model,
      rung: entry.rung,
      nativeVariant: entry.rung,
      nativeParameter: "variant",
      origin: entry.origin,
      ...(entry.provenance ? { provenance: entry.provenance } : {}),
    })
  }
  if (members.length === 0)
    errors.push({
      _tag: "effort-config-error",
      pool,
      tier,
      message: `pool ${pool} cannot resolve tier ${tier}: no supported members remain, so the pool does not resolve all three canonical tiers`,
    })
  return { tier, source, members, skipped, references }
}

function applyReferences(
  pool: string,
  tier: EffortTier,
  config: EffortPoolConfig,
  overlay: EffortTierOverlay | undefined,
  pools: ReadonlyMap<string, EffortPoolConfig>,
  visited: ReadonlySet<string>,
  resolved: EffortTierMembers,
  errors: EffortConfigError[],
  skipped: CycleSkipped[],
): EffortTierMembers {
  const references = overlay?.references ?? []
  if (references.length === 0) return resolved
  const members = [...resolved.members]
  const leaves = new Set(members.map(leafKey))
  const records: ResolvedEffortReference[] = []
  for (const reference of references) {
    const record: ResolvedEffortReference = {
      pool: reference.pool,
      tier: reference.tier,
      provenance: reference.provenance,
      evidenceDate: reference.evidenceDate,
      axes: reference.axes,
      band: reference.band,
      members: [],
    }
    records.push(record)
    const target = pools.get(reference.pool)
    if (!target) {
      errors.push({
        _tag: "effort-config-error",
        pool,
        tier,
        message: `tier reference names unknown pool ${reference.pool}`,
      })
      continue
    }
    const refKey = `${reference.pool}#${reference.tier}`
    if (visited.has(refKey)) {
      skipped.push({ _tag: "cycle-skipped", pool: reference.pool, tier: reference.tier, via: { pool, tier } })
      continue
    }
    const inner = resolveTierMembers(
      reference.pool,
      reference.tier,
      target,
      pools,
      new Set([...visited, refKey]),
      errors,
      skipped,
    )
    const contributed: string[] = []
    for (const member of inner.members) {
      const leaf = leafKey(member)
      if (leaves.has(leaf)) continue
      leaves.add(leaf)
      contributed.push(leaf)
      members.push({ ...member, origin: "reference", provenance: reference.provenance })
    }
    records[records.length - 1] = { ...record, members: contributed }
  }
  return { ...resolved, members, references: records }
}

/** Resolve one pool's three canonical tiers against the medium baseline and the cross-pool reference graph. */
export function resolveEffortPool(
  pool: string,
  pools: ReadonlyMap<string, EffortPoolConfig>,
): EffortPoolResolution {
  const config = pools.get(pool)
  const errors: EffortConfigError[] = []
  const skipped: CycleSkipped[] = []
  if (!config) {
    return {
      pool,
      tiers: {
        low: { tier: "low", source: "inherited-medium", members: [], skipped: [], references: [] },
        medium: { tier: "medium", source: "medium", members: [], skipped: [], references: [] },
        high: { tier: "high", source: "inherited-medium", members: [], skipped: [], references: [] },
      },
      errors: [{ _tag: "effort-config-error", pool, message: `unknown pool ${pool}` }],
      skipped,
    }
  }
  const tiers = {
    low: resolveTierMembers(pool, "low", config, pools, new Set([`${pool}#low`]), errors, skipped),
    medium: resolveTierMembers(pool, "medium", config, pools, new Set([`${pool}#medium`]), errors, skipped),
    high: resolveTierMembers(pool, "high", config, pools, new Set([`${pool}#high`]), errors, skipped),
  } as Record<EffortTier, EffortTierMembers>
  return { pool, tiers, errors, skipped }
}

/**
 * Validate the whole resolved pool set, not just one requested leaf (D1 §5):
 * per-pool resolution errors plus the cross-pool reference DAG check. A cycle
 * is a configuration error here and a `cycle-skipped` record at runtime.
 */
export function validateEffortPools(pools: ReadonlyMap<string, EffortPoolConfig>): readonly EffortConfigError[] {
  const errors: EffortConfigError[] = []
  for (const pool of pools.keys()) errors.push(...resolveEffortPool(pool, pools).errors)

  const edges = new Map<string, { pool: string; tier: EffortTier; to: string }[]>()
  for (const [name, config] of pools) {
    for (const tier of ["low", "high"] as const) {
      const from = `${name}#${tier}`
      edges.set(
        from,
        (config.overlays?.[tier]?.references ?? []).map((reference) => ({
          pool: name,
          tier,
          to: `${reference.pool}#${reference.tier}`,
        })),
      )
    }
  }
  const state = new Map<string, "open" | "done">()
  const stack: string[] = []
  const reported = new Set<string>()
  const visit = (node: string) => {
    state.set(node, "open")
    stack.push(node)
    for (const edge of edges.get(node) ?? []) {
      if (!edges.has(edge.to) && !pools.has(edge.to.slice(0, edge.to.indexOf("#")))) continue
      if (state.get(edge.to) === "open") {
        const cycle = [...stack.slice(stack.indexOf(edge.to)), edge.to].join(" -> ")
        if (!reported.has(cycle)) {
          reported.add(cycle)
          errors.push({
            _tag: "effort-config-error",
            pool: edge.pool,
            tier: edge.tier,
            message: `tier reference cycle: ${cycle}`,
          })
        }
      } else if (state.get(edge.to) === undefined) visit(edge.to)
    }
    stack.pop()
    state.set(node, "done")
  }
  for (const node of edges.keys()) if (state.get(node) === undefined) visit(node)
  return errors
}
