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

/** Not implemented in the failing-first commit. */
export const walkDecisionPools = (_roots: readonly DecisionNode[], _state: WalkState, _hooks: WalkHooks): WalkResult => ({
  events: [],
})
