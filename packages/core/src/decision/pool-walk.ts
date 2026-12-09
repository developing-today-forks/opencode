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
  | { readonly outcome: "skipped-empty"; readonly pool_id: string; readonly tier: ModelRouteExpansion.EffortTier; readonly path: Path }
  | { readonly outcome: "skipped-empty"; readonly pool_id: string; readonly path: Path }
  | { readonly outcome: "already-processed"; readonly path: Path; readonly first_seen_path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "tier-limit-exceeded" | "walled-skipped" | "budget-skipped"; readonly path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "attempted" | "success" | "failed"; readonly path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "expansion-budget-exceeded"; readonly path: Path; readonly budget: number }

/** The first outcome recorded for a leaf; a skip outcome is replayed verbatim on re-encounter. */
export type LeafOutcome = "tier-limit-exceeded" | "walled-skipped" | "budget-skipped" | "attempted"

export interface WalkState {
  /** JSON-encoded tagged paths of pools already expanded; a pool is visited once per unique tagged path. */
  readonly visitedPools: Set<string>
  readonly visitedLeaves: Map<string, { readonly path: Path; readonly member: D1ResolvedMember; readonly outcome: LeafOutcome }>
}

export interface WalkHooks {
  readonly isTierLimitExceeded: (member: D1ResolvedMember) => boolean
  readonly isWalled: (member: D1ResolvedMember) => boolean
  readonly isBudgetClosed: (member: D1ResolvedMember) => boolean
  readonly attempt: (member: D1ResolvedMember) => "success" | "failed"
}

export interface WalkOptions {
  /**
   * Cap on pool expansions for one walk. A pool reached through a new tagged
   * path expands again, so without a cap a layered shared-pool DAG expands
   * once per distinct path (2^n for n two-choice layers) on the all-fail
   * walk. Defaults to `defaultExpansionBudget(roots)`.
   *
   * An explicit value must be a non-negative safe integer; anything else
   * (NaN, Infinity, a negative or fractional number) throws a `RangeError`
   * before the walk starts, because a value the `>=` check can never reach
   * would silently restore the unbounded walk.
   */
  readonly maxExpansions?: number
}

/** The budget a walk enforces: the validated explicit option, or the graph-size default. */
export const resolveExpansionBudget = (roots: readonly DecisionNode[], options?: WalkOptions): number => {
  const explicit = options?.maxExpansions
  if (explicit == null) return defaultExpansionBudget(roots)
  if (!Number.isSafeInteger(explicit) || explicit < 0)
    throw new RangeError(`maxExpansions must be a non-negative safe integer, got ${String(explicit)}`)
  return explicit
}

/**
 * Default expansion budget for a walk: `nodes + edges + 1` over the distinct
 * nodes reachable from the roots, where edges counts each distinct
 * pool/tier's members plus one synthetic edge per root (the same shape as
 * the bound the per-path keying removed). The count is a function of the
 * graph size, never of the number of distinct paths through it, so the
 * walk's expansions — and therefore its emitted events — stay bounded even
 * when the path count is exponential.
 */
export const defaultExpansionBudget = (roots: readonly DecisionNode[]): number => {
  const seen = new Set<DecisionNode>()
  const stack = [...roots]
  let edges = roots.length
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === undefined || seen.has(node)) continue
    seen.add(node)
    if (node.kind === "leaf") continue
    edges += node.members.length
    stack.push(...node.members)
  }
  return seen.size + edges + 1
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

/**
 * Walk ordered decision roots once, sharing the caller's visit state across roots.
 *
 * A pool expands once per unique tagged path, so the walk stops expanding once
 * `maxExpansions` pool expansions are spent and reports the truncation once as
 * an `expansion-budget-exceeded` event carrying the budget; a winner found
 * before the cap still short-circuits the walk.
 */
export const walkDecisionPools = (
  roots: readonly DecisionNode[],
  state: WalkState,
  hooks: WalkHooks,
  options?: WalkOptions,
): WalkResult => {
  const events: WalkEvent[] = []
  let winner: Extract<DecisionNode, { kind: "leaf" }> | undefined
  const maxExpansions = resolveExpansionBudget(roots, options)
  let expansions = 0
  let exhausted = false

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
    // The expansion budget caps the walk at a function of the graph size,
    // not of the distinct-path count: once spent, the next pool that would
    // expand reports the truncation once and the walk unwinds without a
    // winner (unless one was already found). Cycle-skipped visits above do
    // not consume budget — they are not expansions.
    if (expansions >= maxExpansions) {
      if (!exhausted) {
        exhausted = true
        events.push({ outcome: "expansion-budget-exceeded", path, budget: maxExpansions })
      }
      return false
    }
    expansions += 1
    state.visitedPools.add(key)

    if (node.members.length === 0) {
      if (node.kind === "tier") events.push({ outcome: "skipped-empty", pool_id: node.pool_id, tier: node.tier, path })
      else events.push({ outcome: "skipped-empty", pool_id: node.pool_id, path })
      return false
    }

    for (const member of node.members) {
      if (exhausted) break
      if (visit(member, path)) return true
    }
    return false
  }

  for (const root of roots) {
    if (exhausted) break
    if (visit(root, [])) break
  }
  return winner === undefined ? { events } : { events, winner }
}
