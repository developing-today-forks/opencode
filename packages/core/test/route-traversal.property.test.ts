import { describe, expect, test } from "bun:test"
import FastCheck from "fast-check"
import {
  DEFAULT_MAX_POOL_EXPANSIONS,
  walkDecisionPools,
  type D1ResolvedMember,
  type DecisionNode,
  type LeafIdentity,
  type Path,
  type PathKey,
  type WalkEvent,
  type WalkState,
} from "@opencode/core/decision/pool-walk"

type Outcome = "tier-limit" | "wall" | "budget" | "success" | "failed"
type NodeSpec =
  | { readonly kind: "pool"; readonly id: number; readonly members: readonly number[] }
  | { readonly kind: "tier"; readonly id: number; readonly tier: "low" | "medium" | "high"; readonly members: readonly number[] }
  | { readonly kind: "leaf"; readonly member: number; readonly outcome: Outcome; readonly omitted: boolean }
type GraphSpec = { readonly nodes: readonly NodeSpec[]; readonly roots: readonly number[] }

const member = (door: string, model: string, nativeVariant: string | undefined): D1ResolvedMember => ({
  door,
  model,
  nativeVariant,
  nativeParameter: nativeVariant === undefined ? "omitted" : "variant",
})

const memberFor = (id: number, omitted: boolean): D1ResolvedMember =>
  member(id % 2 === 0 ? "vendor/a" : "vendor/a/b", id % 2 === 0 ? "b/c" : "c", omitted ? undefined : id % 2 === 0 ? "v/x" : "x")

const leafIdentity = (value: D1ResolvedMember): LeafIdentity => [
  value.door,
  value.model,
  value.nativeParameter === "omitted" ? ["omitted"] : ["variant", value.nativeVariant ?? ""],
]

const pathKey = (node: NodeSpec): PathKey =>
  node.kind === "pool"
    ? { kind: "pool", pool_id: `pool-${node.id}` }
    : node.kind === "tier"
      ? { kind: "tier", pool_id: `pool-${node.id}`, tier: node.tier }
      : { kind: "leaf", identity: leafIdentity(memberFor(node.member, node.omitted)) }

const graph = FastCheck.integer({ min: 1, max: 9 }).chain((size) => {
  const edge = FastCheck.array(FastCheck.integer({ min: 0, max: size - 1 }), { maxLength: 4 })
  const pool = FastCheck.record({ id: FastCheck.integer({ min: 0, max: 4 }), members: edge })
  const tier = FastCheck.record({
    id: FastCheck.integer({ min: 0, max: 4 }),
    tier: FastCheck.constantFrom("low" as const, "medium" as const, "high" as const),
    members: edge,
  })
  const leaf = FastCheck.record({
    member: FastCheck.integer({ min: 0, max: 4 }),
    outcome: FastCheck.constantFrom("tier-limit" as const, "wall" as const, "budget" as const, "success" as const, "failed" as const),
    omitted: FastCheck.boolean(),
  })
  const node = FastCheck.oneof(
    pool.map((value) => ({ kind: "pool" as const, ...value })),
    tier.map((value) => ({ kind: "tier" as const, ...value })),
    leaf.map((value) => ({ kind: "leaf" as const, ...value })),
  )
  return FastCheck.tuple(
    FastCheck.array(node, { minLength: size, maxLength: size }),
    FastCheck.array(FastCheck.integer({ min: 0, max: size - 1 }), { minLength: 1, maxLength: 3 }),
  ).map(([nodes, roots]) => ({ nodes: nodes as NodeSpec[], roots }))
})

const materialize = (spec: GraphSpec) => {
  const nodes: DecisionNode[] = spec.nodes.map((item) =>
    item.kind === "leaf"
      ? { kind: "leaf", member: memberFor(item.member, item.omitted) }
      : item.kind === "pool"
        ? { kind: "pool", pool_id: `pool-${item.id}`, members: [] }
        : { kind: "tier", pool_id: `pool-${item.id}`, tier: item.tier, members: [] },
  )
  for (const [index, item] of spec.nodes.entries()) {
    if (item.kind === "leaf") continue
    ;(nodes[index] as { members: readonly DecisionNode[] }).members = item.members.map((target) => nodes[target]!)
  }
  return spec.roots.map((root) => nodes[root]!)
}

const identityKey = (identity: LeafIdentity) => JSON.stringify(identity)

type RefResult = {
  readonly events: WalkEvent[]
  readonly winner?: number
  readonly attempted: string[]
  readonly reached: Set<string>
  readonly outcomes: Map<string, Outcome>
  readonly expanded: Set<string>
  readonly edgeCount: number
}

/** Independent depth-first oracle for the D5 contract. Its visit state is derived from the
 * contract itself — a pool is expanded once per unique tagged path, a pool among its own
 * ancestors is a cycle, and a skipped leaf replays its skip reason — not from the
 * implementation's keying. */
const referenceWalk = (spec: GraphSpec): RefResult => {
  const events: WalkEvent[] = []
  const expanded = new Set<string>()
  const leaves = new Map<string, Path>()
  const attempted: string[] = []
  const reached = new Set<string>()
  const outcomes = new Map<string, Outcome>()
  let winner: number | undefined
  const visit = (index: number, path: Path, ancestors: readonly string[]): boolean => {
    const node = spec.nodes[index]!
    const currentPath = [...path, pathKey(node)]
    if (node.kind === "leaf") {
      const identity = leafIdentity(memberFor(node.member, node.omitted))
      const key = identityKey(identity)
      reached.add(key)
      const first = leaves.get(key)
      if (first) {
        const prior = outcomes.get(key)
        if (prior === "tier-limit") events.push({ outcome: "tier-limit-exceeded", path: currentPath, identity })
        else if (prior === "wall") events.push({ outcome: "walled-skipped", path: currentPath, identity })
        else if (prior === "budget") events.push({ outcome: "budget-skipped", path: currentPath, identity })
        else events.push({ outcome: "already-processed", path: currentPath, first_seen_path: first, identity })
        return false
      }
      leaves.set(key, currentPath)
      outcomes.set(key, node.outcome)
      if (node.outcome === "tier-limit") events.push({ outcome: "tier-limit-exceeded", path: currentPath, identity })
      else if (node.outcome === "wall") events.push({ outcome: "walled-skipped", path: currentPath, identity })
      else if (node.outcome === "budget") events.push({ outcome: "budget-skipped", path: currentPath, identity })
      else {
        attempted.push(key)
        events.push({ outcome: "attempted", path: currentPath, identity })
        if (node.outcome === "success") {
          events.push({ outcome: "success", path: currentPath, identity })
          winner = index
          return true
        }
        events.push({ outcome: "failed", path: currentPath, identity })
      }
      return false
    }
    const own = JSON.stringify(pathKey(node))
    if (ancestors.includes(own) || expanded.has(JSON.stringify(currentPath))) {
      events.push({ outcome: "cycle-skipped", path: currentPath })
      return false
    }
    expanded.add(JSON.stringify(currentPath))
    if (node.members.length === 0) {
      if (node.kind === "tier")
        events.push({ outcome: "skipped-empty", pool_id: `pool-${node.id}`, tier: node.tier, path: currentPath })
      else events.push({ outcome: "skipped-empty", pool_id: `pool-${node.id}`, path: currentPath })
      return false
    }
    return node.members.some((target) => visit(target, currentPath, [...ancestors, own]))
  }
  const synthetic = spec.roots.length
  for (const root of spec.roots) if (visit(root, [], [])) break
  const edgeCount = spec.nodes.reduce((sum, node) => sum + (node.kind === "leaf" ? 0 : node.members.length), synthetic)
  return { events, winner, attempted, reached, outcomes, expanded, edgeCount }
}

const signature = (events: readonly WalkEvent[]) => JSON.stringify(events)

describe("ordered decision-pool traversal", () => {
  test("matches the seeded graph oracle across shared nodes, cycles, duplicates and skip outcomes", () => {
    FastCheck.assert(
      FastCheck.property(graph, (spec) => {
        const roots = materialize(spec)
        const reference = referenceWalk(spec)
        const attemptCalls: string[] = []
        const outcome = reference.outcomes
        const hooks = {
          isTierLimitExceeded: (item: D1ResolvedMember) => outcome.get(identityKey(leafIdentity(item))) === "tier-limit",
          isWalled: (item: D1ResolvedMember) => outcome.get(identityKey(leafIdentity(item))) === "wall",
          isBudgetClosed: (item: D1ResolvedMember) => outcome.get(identityKey(leafIdentity(item))) === "budget",
          attempt: (item: D1ResolvedMember) => {
            const key = identityKey(leafIdentity(item))
            attemptCalls.push(key)
            return outcome.get(key) === "success" ? "success" as const : "failed" as const
          },
        }
        const state = { visitedPools: new Set<string>(), visitedLeaves: new Map() }
        const result = walkDecisionPools(roots, state, hooks)
        expect(signature(result.events)).toBe(signature(reference.events))
        expect(result.winner && identityKey(leafIdentity(result.winner.member))).toBe(
          reference.winner === undefined
            ? undefined
            : identityKey(leafIdentity(memberFor((spec.nodes[reference.winner] as Extract<NodeSpec, { kind: "leaf" }>).member, (spec.nodes[reference.winner] as Extract<NodeSpec, { kind: "leaf" }>).omitted))),
        )
        expect(attemptCalls).toEqual(reference.attempted)
        expect(new Set(attemptCalls).size).toBe(attemptCalls.length)
        expect(state.visitedPools.size).toBe(reference.expanded.size)
        expect(state.visitedLeaves.size).toBe(reference.reached.size)
        // Restored size bound (#3091): the walk carries an explicit expansion
        // budget, so pool expansions are bounded by the budget — not by the
        // number of distinct paths — and every event belongs to one visit, of
        // which there are at most roots + expansions x fan-out, with at most
        // two events per visit. The oracle regime never hits the default budget.
        const maxFanout = Math.max(1, ...spec.nodes.map((node) => (node.kind === "leaf" ? 0 : node.members.length)))
        expect(state.visitedPools.size).toBeLessThanOrEqual(DEFAULT_MAX_POOL_EXPANSIONS)
        expect(result.events.length).toBeLessThanOrEqual(2 * (spec.roots.length + state.visitedPools.size * maxFanout))
        expect(result.events.some((event) => event.outcome === "budget-exhausted")).toBe(false)
        if (reference.winner === undefined) {
          const covered = new Set(
            reference.events
              .filter((event) => ["attempted", "walled-skipped", "tier-limit-exceeded", "budget-skipped"].includes(event.outcome))
              .map((event) => "identity" in event ? identityKey(event.identity) : ""),
          )
          expect(covered).toEqual(reference.reached)
        }
      }),
      { seed: 9399, numRuns: 500 },
    )
  })

  test("a layered shared-pool DAG terminates under the expansion budget on the all-fail walk", () => {
    // 20 layers of 2 pools; every pool points at both pools of the next layer
    // and the last layer points at two failing leaves: 2^20 distinct paths,
    // 42 pools, 2 leaves. Unbounded, the all-fail walk would expand once per
    // path; the explicit budget stops it after a single budget-exhausted event.
    const layers = 20
    const leafA = { kind: "leaf", member: member("door/a", "model/a", "v/1") } as const
    const leafB = { kind: "leaf", member: member("door/b", "model/b", "v/2") } as const
    const failHooks = {
      isTierLimitExceeded: () => false,
      isWalled: () => false,
      isBudgetClosed: () => false,
      attempt: () => "failed" as const,
    }
    let next: DecisionNode[] = [
      { kind: "pool", pool_id: "layer-19-a", members: [leafA, leafB] },
      { kind: "pool", pool_id: "layer-19-b", members: [leafA, leafB] },
    ]
    for (let layer = layers - 2; layer >= 0; layer--) {
      next = [
        { kind: "pool", pool_id: `layer-${layer}-a`, members: next },
        { kind: "pool", pool_id: `layer-${layer}-b`, members: next },
      ]
    }
    const root = next[0]!
    expect(2 ** layers).toBeGreaterThan(DEFAULT_MAX_POOL_EXPANSIONS)

    const smallBudget: WalkState = { visitedPools: new Set(), visitedLeaves: new Map(), maxPoolExpansions: 50 }
    const small = walkDecisionPools([root], smallBudget, failHooks)
    expect(small.winner).toBeUndefined()
    expect(smallBudget.visitedPools.size).toBeLessThanOrEqual(50)
    expect(small.events.filter((event) => event.outcome === "budget-exhausted")).toHaveLength(1)
    expect(small.events.length).toBeLessThanOrEqual(2 * (1 + smallBudget.visitedPools.size * 2))

    const defaultBudget: WalkState = { visitedPools: new Set(), visitedLeaves: new Map() }
    const bounded = walkDecisionPools([root], defaultBudget, failHooks)
    expect(bounded.winner).toBeUndefined()
    expect(defaultBudget.visitedPools.size).toBeLessThanOrEqual(DEFAULT_MAX_POOL_EXPANSIONS)
    expect(bounded.events.filter((event) => event.outcome === "budget-exhausted")).toHaveLength(1)
    expect(bounded.events.length).toBeLessThanOrEqual(2 * (1 + defaultBudget.visitedPools.size * 2))
  })

  test("a successful leaf stops traversal before later roots and callbacks", () => {
    const first = { kind: "leaf", member: member("door/1", "model/a#1", "v/high") } as const
    const later = { kind: "leaf", member: member("door/2", "model/b", "v/medium") } as const
    const calls: string[] = []
    const result = walkDecisionPools(
      [{ kind: "pool", pool_id: "outer", members: [first] }, { kind: "pool", pool_id: "later", members: [later] }],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      {
        isTierLimitExceeded: () => false,
        isWalled: () => false,
        isBudgetClosed: () => false,
        attempt: (item) => {
          calls.push(item.door)
          return "success"
        },
      },
    )
    expect(calls).toEqual(["door/1"])
    expect(result.winner).toBe(first)
    expect(result.events.at(-1)?.outcome).toBe("success")
  })

  test("empty tiers emit once and then report a cycle at the repeated tagged path", () => {
    const empty = { kind: "tier", pool_id: "empty", tier: "low", members: [] } as const
    const result = walkDecisionPools(
      [empty, empty],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      { isTierLimitExceeded: () => false, isWalled: () => false, isBudgetClosed: () => false, attempt: () => "failed" },
    )
    expect(result.events.map((event) => event.outcome)).toEqual(["skipped-empty", "cycle-skipped"])
  })

  test("a pool shared by two distinct paths is walked on both, not reported as a cycle", () => {
    const leaf = { kind: "leaf", member: member("door", "model", "variant") } as const
    const shared = { kind: "pool", pool_id: "shared", members: [leaf] } as const
    const calls: string[] = []
    const result = walkDecisionPools(
      [
        { kind: "pool", pool_id: "left", members: [shared] },
        { kind: "pool", pool_id: "right", members: [shared] },
      ],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      {
        isTierLimitExceeded: () => false,
        isWalled: () => false,
        isBudgetClosed: () => false,
        attempt: (item) => {
          calls.push(item.door)
          return "failed"
        },
      },
    )
    expect(calls).toEqual(["door"])
    expect(result.events.map((event) => event.outcome)).toEqual(["attempted", "failed", "already-processed"])
  })

  test("a pool reachable from itself still terminates as a cycle", () => {
    const members: DecisionNode[] = []
    const self = { kind: "pool", pool_id: "self", members } as const
    members.push(self)
    const result = walkDecisionPools(
      [self],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      { isTierLimitExceeded: () => false, isWalled: () => false, isBudgetClosed: () => false, attempt: () => "failed" },
    )
    expect(result.events.map((event) => event.outcome)).toEqual(["cycle-skipped"])
  })

  test("a leaf re-encountered after a wall skip reports the wall skip again", () => {
    const leaf = { kind: "leaf", member: member("door", "model", "variant") } as const
    const result = walkDecisionPools(
      [
        { kind: "pool", pool_id: "left", members: [leaf] },
        { kind: "pool", pool_id: "right", members: [leaf] },
      ],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      { isTierLimitExceeded: () => false, isWalled: () => true, isBudgetClosed: () => false, attempt: () => "failed" },
    )
    expect(result.events.map((event) => event.outcome)).toEqual(["walled-skipped", "walled-skipped"])
  })

  test("an empty non-tier pool emits skipped-empty", () => {
    const result = walkDecisionPools(
      [{ kind: "pool", pool_id: "empty", members: [] }],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      { isTierLimitExceeded: () => false, isWalled: () => false, isBudgetClosed: () => false, attempt: () => "failed" },
    )
    expect(result.events.map((event) => event.outcome)).toEqual(["skipped-empty"])
  })

  test("tier-limit preflight precedes wall and budget checks and skipped leaves are never attempted", () => {
    const leaf = { kind: "leaf", member: member("door", "model", "variant") } as const
    const calls: string[] = []
    const result = walkDecisionPools(
      [leaf],
      { visitedPools: new Set(), visitedLeaves: new Map() },
      {
        isTierLimitExceeded: () => true,
        isWalled: () => {
          calls.push("wall")
          return true
        },
        isBudgetClosed: () => {
          calls.push("budget")
          return true
        },
        attempt: () => {
          calls.push("attempt")
          return "failed"
        },
      },
    )
    expect(result.events.map((event) => event.outcome)).toEqual(["tier-limit-exceeded"])
    expect(calls).toEqual([])
  })
})
