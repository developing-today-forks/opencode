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
  | { readonly outcome: "already-processed"; readonly path: Path; readonly first_seen_path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "tier-limit-exceeded" | "walled-skipped" | "budget-skipped"; readonly path: Path; readonly identity: LeafIdentity }
  | { readonly outcome: "attempted" | "success" | "failed"; readonly path: Path; readonly identity: LeafIdentity }

export interface WalkState {
  readonly visitedPools: Set<string>
  readonly visitedLeaves: Map<string, { readonly path: Path; readonly member: D1ResolvedMember }>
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

const poolKey = (node: Exclude<DecisionNode, { kind: "leaf" }>): string =>
  node.kind === "pool"
    ? JSON.stringify(["pool", node.pool_id])
    : JSON.stringify(["tier", node.pool_id, node.tier])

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
  let winner: Extract<DecisionNode, { kind: "leaf" }> | undefined

  const visit = (node: DecisionNode, parentPath: Path): boolean => {
    const path = [...parentPath, pathKey(node)]
    if (node.kind === "leaf") {
      const identity = identityOf(node.member)
      const key = JSON.stringify(identity)
      const first = state.visitedLeaves.get(key)
      if (first) {
        events.push({ outcome: "already-processed", path, first_seen_path: first.path, identity })
        return false
      }
      state.visitedLeaves.set(key, { path, member: node.member })

      if (hooks.isTierLimitExceeded(node.member)) {
        events.push({ outcome: "tier-limit-exceeded", path, identity })
        return false
      }
      if (hooks.isWalled(node.member)) {
        events.push({ outcome: "walled-skipped", path, identity })
        return false
      }
      if (hooks.isBudgetClosed(node.member)) {
        events.push({ outcome: "budget-skipped", path, identity })
        return false
      }

      events.push({ outcome: "attempted", path, identity })
      if (hooks.attempt(node.member) === "success") {
        events.push({ outcome: "success", path, identity })
        winner = node
        return true
      }
      events.push({ outcome: "failed", path, identity })
      return false
    }

    const key = poolKey(node)
    if (state.visitedPools.has(key)) {
      events.push({ outcome: "cycle-skipped", path })
      return false
    }
    state.visitedPools.add(key)

    if (node.kind === "tier" && node.members.length === 0) {
      events.push({ outcome: "skipped-empty", pool_id: node.pool_id, tier: node.tier, path })
      return false
    }

    for (const member of node.members) if (visit(member, path)) return true
    return false
  }

  for (const root of roots) if (visit(root, [])) break
  return winner === undefined ? { events } : { events, winner }
}
