import { describe, expect, test } from "bun:test"
import { ModelRoute } from "@opencode/core/model-route"

// Oracle: the D1 conflict contract — a leaf conflicts only when two paths define
// different rungs for it. A path with no mapping contributes nothing.
const definition = (mappedFirst: boolean) => {
  const mapped = {
    selection: "ordered" as const,
    weights: [1],
    children: [
      {
        leaf: 0,
        effort: { low: "low-rung", medium: "medium-rung", high: "high-rung" },
      },
    ],
  }
  const unmapped = { selection: "ordered" as const, weights: [1], children: [{ leaf: 0 }] }
  return {
    id: "nested-effort",
    targets: [ModelRoute.ref({ providerID: "p", model: "m0" })],
    targetVariants: [{}],
    health: ModelRoute.policy(),
    nodes: [
      { selection: "ordered" as const, weights: [1, 1], children: [{ node: 1 }, { node: 2 }] },
      ...(mappedFirst ? [mapped, unmapped] : [unmapped, mapped]),
    ],
  } as unknown as ModelRoute.Definition
}

describe("ModelRoute nested effort conflicts", () => {
  test("a defined rung plus an unmapped path is not a conflict, in either walk order", () => {
    for (const mappedFirst of [true, false]) {
      const value = definition(mappedFirst)
      expect(ModelRoute.conflictingEffortTargets(value, "medium")).toEqual([])
      expect(ModelRoute.effortForTarget(value, 0, "medium")).toBe("medium-rung")
    }
  })

  test("a leaf reached only by unmapped paths has no effective rung and no conflict", () => {
    const value = {
      id: "unmapped-only",
      targets: [ModelRoute.ref({ providerID: "p", model: "m0" })],
      targetVariants: [{}],
      health: ModelRoute.policy(),
      nodes: [{ selection: "ordered" as const, weights: [1], children: [{ leaf: 0 }] }],
    } as unknown as ModelRoute.Definition
    expect(ModelRoute.conflictingEffortTargets(value, "medium")).toEqual([])
    expect(ModelRoute.effortForTarget(value, 0, "medium")).toBeUndefined()
  })

  test("two different defined rungs across paths still conflict", () => {
    const value = {
      id: "true-conflict",
      targets: [ModelRoute.ref({ providerID: "p", model: "m0" })],
      targetVariants: [{}],
      health: ModelRoute.policy(),
      nodes: [
        { selection: "ordered" as const, weights: [1, 1], children: [{ node: 1 }, { node: 2 }] },
        {
          selection: "ordered" as const,
          weights: [1],
          children: [{ leaf: 0, effort: { low: "a", medium: "a", high: "a" } }],
        },
        {
          selection: "ordered" as const,
          weights: [1],
          children: [{ leaf: 0, effort: { low: "b", medium: "b", high: "b" } }],
        },
      ],
    } as unknown as ModelRoute.Definition
    expect(ModelRoute.conflictingEffortTargets(value, "medium")).toEqual([0])
  })

  test("a target-variant fallback rung counts as a defined mapping", () => {
    const value = {
      id: "variant-fallback",
      targets: [ModelRoute.ref({ providerID: "p", model: "m0" })],
      targetVariants: [{ effort: { low: "v-low", medium: "v-medium", high: "v-high" } }],
      health: ModelRoute.policy(),
      nodes: [
        { selection: "ordered" as const, weights: [1, 1], children: [{ node: 1 }, { node: 2 }] },
        {
          selection: "ordered" as const,
          weights: [1],
          children: [{ leaf: 0, effort: { low: "v-low", medium: "v-medium", high: "v-high" } }],
        },
        { selection: "ordered" as const, weights: [1], children: [{ leaf: 0 }] },
      ],
    } as unknown as ModelRoute.Definition
    expect(ModelRoute.conflictingEffortTargets(value, "medium")).toEqual([])
    expect(ModelRoute.effortForTarget(value, 0, "medium")).toBe("v-medium")
  })
})
