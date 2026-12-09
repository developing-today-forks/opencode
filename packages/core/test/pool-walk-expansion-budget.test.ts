import { describe, expect, test } from "bun:test"
import {
  defaultExpansionBudget,
  walkDecisionPools,
  type D1ResolvedMember,
  type DecisionNode,
  type WalkEvent,
} from "@opencode/core/decision/pool-walk"

/**
 * Layered shared-pool DAG stress test (#3091).
 *
 * Oracle: the counting argument in the issue — a layered graph where each
 * layer's pools both point at both pools of the next layer has 2^n distinct
 * tagged paths for n layers, so an unbounded all-fail walk expands once per
 * path. The expansion budget must cap the walk at a function of the graph
 * size instead, report the truncation once, and still terminate.
 */

const leafMember = (id: string): D1ResolvedMember => ({
  door: `door/${id}`,
  model: "model",
  nativeVariant: "v",
  nativeParameter: "variant",
})

const failHooks = {
  isTierLimitExceeded: () => false,
  isWalled: () => false,
  isBudgetClosed: () => false,
  attempt: () => "failed" as const,
}

/** 20 layers of 2 pools; each pool points at both members of the next layer (the last layer's pools point at both leaves). */
const buildLayeredDag = (layers: number): DecisionNode[] => {
  let current: DecisionNode[] = [
    { kind: "leaf", member: leafMember("a") },
    { kind: "leaf", member: leafMember("b") },
  ]
  let roots: DecisionNode[] = current
  for (let layer = layers - 1; layer >= 0; layer--) {
    const poolA: DecisionNode = { kind: "pool", pool_id: `layer-${layer}-a`, members: current }
    const poolB: DecisionNode = { kind: "pool", pool_id: `layer-${layer}-b`, members: current }
    roots = [poolA, poolB]
    current = roots
  }
  return roots
}

const budgetEvents = (events: readonly WalkEvent[]) =>
  events.filter(
    (event): event is Extract<WalkEvent, { outcome: "expansion-budget-exceeded" }> =>
      event.outcome === "expansion-budget-exceeded",
  )

describe("decision-pool expansion budget", () => {
  test("a 20-layer shared-pool DAG with all attempts failing truncates at the graph-size budget", () => {
    const roots = buildLayeredDag(20)
    // 2 roots x 2^19 distinct tagged paths = 2^20 paths through the DAG.
    // Budget is nodes + edges + 1: 42 nodes (40 pools + 2 leaves) and 82
    // edges (40 pools x 2 members + 2 roots) = 125.
    expect(defaultExpansionBudget(roots)).toBe(125)
    const state = { visitedPools: new Set<string>(), visitedLeaves: new Map() }
    const result = walkDecisionPools(roots, state, failHooks)
    expect(result.winner).toBeUndefined()
    expect(state.visitedPools.size).toBe(125)
    const exceeded = budgetEvents(result.events)
    expect(exceeded).toHaveLength(1)
    expect(exceeded[0]?.budget).toBe(125)
    // Events stay bounded by the same graph-size function (each visit emits
    // at most two events; visits are roots plus one member call per
    // expansion fan-out; the single budget event is the +1) — far below
    // the 2^20 distinct paths the unbounded walk would emit events for.
    expect(result.events.length).toBeLessThanOrEqual(2 * (2 + 125 * 2) + 1)
    // The walk still did real work before truncating: both distinct leaves
    // were attempted exactly once (leaves dedupe globally), and no
    // truncation was misreported as a cycle — a DAG has none.
    expect(result.events.filter((event) => event.outcome === "attempted")).toHaveLength(2)
    expect(result.events.filter((event) => event.outcome === "cycle-skipped")).toHaveLength(0)
  })

  test("an explicit small budget reports exhaustion once and unwinds", () => {
    const leaf: DecisionNode = { kind: "leaf", member: leafMember("shared") }
    const shared: DecisionNode = { kind: "pool", pool_id: "shared", members: [leaf] }
    const roots: DecisionNode[] = [
      { kind: "pool", pool_id: "left", members: [shared] },
      { kind: "pool", pool_id: "right", members: [shared] },
    ]
    const state = { visitedPools: new Set<string>(), visitedLeaves: new Map() }
    const result = walkDecisionPools(roots, state, failHooks, { maxExpansions: 3 })
    expect(result.winner).toBeUndefined()
    expect(state.visitedPools.size).toBe(3)
    expect(result.events.map((event) => event.outcome)).toEqual(["attempted", "failed", "expansion-budget-exceeded"])
    expect(budgetEvents(result.events)[0]?.budget).toBe(3)
  })

  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 2.5])(
    "an invalid explicit budget (%p) throws before the walk starts (#3095)",
    (maxExpansions) => {
      // Oracle: `expansions >= NaN` and `>= Infinity` are never true, so
      // accepting either would silently restore the unbounded walk.
      const roots = buildLayeredDag(20)
      const state = { visitedPools: new Set<string>(), visitedLeaves: new Map() }
      let attempts = 0
      const hooks = { ...failHooks, attempt: () => (attempts++, "failed" as const) }
      expect(() => walkDecisionPools(roots, state, hooks, { maxExpansions })).toThrow(RangeError)
      expect(attempts).toBe(0)
      expect(state.visitedPools.size).toBe(0)
    },
  )

  test("a zero budget is valid and truncates before the first expansion", () => {
    const roots = buildLayeredDag(3)
    const state = { visitedPools: new Set<string>(), visitedLeaves: new Map() }
    const result = walkDecisionPools(roots, state, failHooks, { maxExpansions: 0 })
    expect(result.winner).toBeUndefined()
    expect(state.visitedPools.size).toBe(0)
    const exceeded = budgetEvents(result.events)
    expect(exceeded).toHaveLength(1)
    expect(exceeded[0]?.budget).toBe(0)
  })
})
