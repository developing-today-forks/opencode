import type { ModelRouteExpansion } from "../model-route-expansion.js"

/** A member after D1 has resolved the requested effort tier. */
export type D1ResolvedMember = Extract<ModelRouteExpansion.EffortTierResolution, { _tag: "resolved" }>["members"][number]

export type DecisionNode =
  | { readonly kind: "pool"; readonly pool_id: string; readonly members: readonly DecisionNode[] }
  | {
      readonly kind: "tier"
      readonly pool_id: string
      readonly tier: ModelRouteExpansion.EffortTier
      readonly members: readonly DecisionNode[]
    }
  | { readonly kind: "leaf"; readonly member: D1ResolvedMember }

export type PathKey =
  | { readonly kind: "pool"; readonly pool_id: string }
  | { readonly kind: "tier"; readonly pool_id: string; readonly tier: ModelRouteExpansion.EffortTier }
  | { readonly kind: "leaf"; readonly identity: LeafIdentity }

export type LeafIdentity = readonly [door: string, model: string, variant: readonly ["variant", string] | readonly ["omitted"]]
export type Path = readonly PathKey[]

export type WalkEvent =
  | { readonly outcome: "cycle-skipped"; readonly path: Path }
  | { readonly outcome: "budget-exhausted"; readonly path: Path }
  | { readonly outcome: "skipped-empty"; readonly pool_id: string; readonly tier: ModelRouteExpansion.EffortTier; readonly path: Path }
  | { readonly outcome: "skipped-empty"; readonly pool_id: string; readonly path: Path }
  | { readonly outcome: "already-processed"; readonly path: Path; readonly first_seen_path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "tier-limit-exceeded" | "walled-skipped" | "budget-skipped"; readonly path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "attempted" | "success" | "failed"; readonly path: Path; readonly identity: LeafIdentity }

/** The first outcome recorded for a leaf; a skip outcome is replayed verbatim on re-encounter. */
export type LeafOutcome = "tier-limit-exceeded" | "walled-skipped" | "budget-skipped" | "attempted"

/**
 * Default cap on pool expansions in one walk. A pool expands once per unique
 * tagged path, so a layered shared-pool DAG has exponentially many distinct
 * paths (2^n for n layers of 2 pools); without a cap the all-fail walk expands
 * once per path. Callers that know their graph is small and want the
 * unbounded walk can raise this per walk via {@link WalkState.maxPoolExpansions}.
 */
export const DEFAULT_MAX_POOL_EXPANSIONS = 10_000

export interface WalkState {
  /** JSON-encoded tagged paths of pools already expanded; a pool is visited once per unique tagged path. */
  readonly visitedPools: Set<string>
  readonly visitedLeaves: Map<string, { readonly path: Path; readonly member: D1ResolvedMember; readonly outcome: LeafOutcome }>
  /**
   * Maximum pool expansions for this walk; defaults to {@link DEFAULT_MAX_POOL_EXPANSIONS}.
   * Once the cap is reached the walk stops after a single `budget-exhausted` event, so
   * pool expansions are bounded by the cap, node visits by roots + expansions x fan-out,
   * and emitted events by two per visit.
   */
  readonly maxPoolExpansions?: number
}

export interface WalkHooks {
  readonly isTierLimitExceeded: (member: D1ResolvedMember) => boolean
  readonly isWalled: (member: D1ResolvedMember) => boolean
  readonly isBudgetClosed: (member: D1ResolvedMember) => boolean
  readonly attempt: (member: D1ResolvedMember) => "success" | "failed"
}

export interface WalkResult {
  readonly events: readonly WalkEvent[]
  readonly winner?: Extract<DecisionNode, { kind: "leaf" }>
}

export const createWalkState = (): WalkState => ({ visitedPools: new Set(), visitedLeaves: new Map() })

const identityOf = (member: D1ResolvedMember): LeafIdentity => [
  member.door,
  member.model,
  member.nativeParameter === "omitted" ? ["omitted"] : ["variant", member.nativeVariant ?? ""],
]

const pathKey = (node: DecisionNode): PathKey =>
  node.kind === "pool"
    ? { kind: "pool", pool_id: node.pool_id }
    : node.kind === "tier"
      ? { kind: "tier", pool_id: node.pool_id, tier: node.tier }
      : { kind: "leaf", identity: identityOf(node.member) }

/** Walk ordered decision roots once, sharing the caller's visit state across roots. */
export const walkDecisionPools = (
  roots: readonly DecisionNode[],
  state: WalkState,
  hooks: WalkHooks,
): WalkResult => {
  const events: WalkEvent[] = []
  const maxPoolExpansions = state.maxPoolExpansions ?? DEFAULT_MAX_POOL_EXPANSIONS
  let winner: Extract<DecisionNode, { kind: "leaf" }> | undefined
  let budgetExhausted = false

  const visit = (node: DecisionNode, parentPath: Path): boolean => {
    const path = [...parentPath, pathKey(node)]
    if (node.kind === "leaf") {
      const identity = identityOf(node.member)
      const key = JSON.stringify(identity)
      const first = state.visitedLeaves.get(key)
      if (first) {
        // A leaf skipped by a preflight check keeps its skip reason: re-encountering it on
        // another path reports why it was skipped, not a bare already-processed.
        if (first.outcome !== "attempted") events.push({ outcome: first.outcome, path, identity })
        else events.push({ outcome: "already-processed", path, first_seen_path: first.path, identity })
        return false
      }

      if (hooks.isTierLimitExceeded(node.member)) {
        state.visitedLeaves.set(key, { path, member: node.member, outcome: "tier-limit-exceeded" })
        events.push({ outcome: "tier-limit-exceeded", path, identity })
        return false
      }
      if (hooks.isWalled(node.member)) {
        state.visitedLeaves.set(key, { path, member: node.member, outcome: "walled-skipped" })
        events.push({ outcome: "walled-skipped", path, identity })
        return false
      }
      if (hooks.isBudgetClosed(node.member)) {
        state.visitedLeaves.set(key, { path, member: node.member, outcome: "budget-skipped" })
        events.push({ outcome: "budget-skipped", path, identity })
        return false
      }

      state.visitedLeaves.set(key, { path, member: node.member, outcome: "attempted" })
      events.push({ outcome: "attempted", path, identity })
      if (hooks.attempt(node.member) === "success") {
        events.push({ outcome: "success", path, identity })
        winner = node
        return true
      }
      events.push({ outcome: "failed", path, identity })
      return false
    }

    // A pool is visited once per unique tagged path: reaching the same pool again through a
    // different path (a DAG) expands it again, while a pool that is its own ancestor is a
    // true cycle, and the exact same tagged path repeated is reported as a cycle too.
    if (parentPath.some((key) => JSON.stringify(key) === JSON.stringify(pathKey(node)))) {
      events.push({ outcome: "cycle-skipped", path })
      return false
    }
    const key = JSON.stringify(path)
    if (state.visitedPools.has(key)) {
      events.push({ outcome: "cycle-skipped", path })
      return false
    }
    // The expansion budget is the only bound on a per-path walk: a layered
    // shared-pool DAG would otherwise expand once per distinct path. On
    // exhaustion the walk stops after this single event; no further pool
    // expands and no further event is emitted.
    if (state.visitedPools.size >= maxPoolExpansions) {
      events.push({ outcome: "budget-exhausted", path })
      budgetExhausted = true
      return false
    }
    state.visitedPools.add(key)

    if (node.members.length === 0) {
      if (node.kind === "tier") events.push({ outcome: "skipped-empty", pool_id: node.pool_id, tier: node.tier, path })
      else events.push({ outcome: "skipped-empty", pool_id: node.pool_id, path })
      return false
    }

    for (const member of node.members) {
      if (visit(member, path)) return true
      if (budgetExhausted) return false
    }
    return false
  }

  for (const root of roots) {
    if (visit(root, [])) break
    if (budgetExhausted) break
  }
  return winner === undefined ? { events } : { events, winner }
}
