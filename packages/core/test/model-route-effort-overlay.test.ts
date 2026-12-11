import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import FastCheck from "fast-check"
import { ConfigModelRoutes } from "@opencode/schema/config/model-routes"
import { expand } from "@opencode/core/config/plugin/model-routes"
import { Model } from "@opencode/core/model"
import { ModelRoute } from "@opencode/core/model-route"
import { Provider } from "@opencode/core/provider"
import { Variant } from "@opencode/core/variant"

type Rung = string | false | { readonly omitted: true }
type Tier = "low" | "medium" | "high"
type OverlayMemberView = { readonly member: string; readonly native: Rung }
type OverlayReferenceView = {
  readonly reference: {
    readonly sourcePool: string
    readonly sourceTier: Tier
    readonly provenance: string
    readonly evidenceDate: string
    readonly supportedAxes: readonly string[]
    readonly qualityBand: { readonly status: "proposed" | "measured"; readonly value: string }
    readonly sourceMeasurements?: Readonly<Record<string, number>>
    readonly sampleCount?: number
  }
  readonly outcome: "proposed" | "imported" | "cycle-skipped" | "invalid"
  readonly importedMembers: readonly string[]
}
type OverlayTierView = {
  readonly origin: string
  readonly members: readonly OverlayMemberView[]
  readonly references: readonly OverlayReferenceView[]
}
type OverlayResultView = {
  readonly pools: ReadonlyMap<string, { readonly tiers: Readonly<Record<Tier, OverlayTierView>> }>
  readonly cycleSkipped: readonly { readonly path: readonly string[] }[]
}

type OverlayRoute = {
  readonly effortOverlays?: OverlayResultView
  readonly diagnostics: readonly string[]
  readonly leaves: readonly {
    readonly ref: { readonly providerID: string; readonly id: string; readonly variant?: string }
    readonly effort?: Readonly<Record<Tier, Rung>>
  }[]
  readonly nodes: readonly {
    readonly providerRoute?: string
    readonly children: readonly {
    readonly leaf?: number
    readonly node?: number
    readonly effortOrder?: Partial<Record<Tier, number>>
    readonly effort?: Partial<Record<Tier, Rung>>
  }[]
  }[]
}

const tiers = ["low", "medium", "high"] as const
const rungs = (low: Rung = "low", medium: Rung = "medium", high: Rung = "xhigh") => ({ low, medium, high })
const model = (id: string) => ({ providerID: "openai", model: id })
const target = (id: string, effort: ReturnType<typeof rungs> = rungs()) => ({ model: model(id), effort })
const nestedTarget = (id: string) => ({ model: { providerID: ModelRoute.PROVIDER_ID, model: id } })
const pool = (
  targets: readonly ReturnType<typeof target>[],
  overlays: unknown = {},
  levels: readonly string[] = tiers,
) =>
  ({
    levels,
    targets,
    effort: { default: "medium", tiers: overlays },
  }) as unknown as ConfigModelRoutes.Route
const expandPools = (
  id: string,
  routes: ReadonlyMap<string, ConfigModelRoutes.Route>,
  names: readonly string[],
  providerRoutes: ReadonlyMap<string, ModelRoute.ProviderRoute> = new Map(),
) => {
  const providerID = Provider.ID.make("openai")
  const models = new Map<string, Model.Info>(
    names.map((name) => {
      const base = Model.Info.default(providerID, Model.ID.make(name))
      return [
        name,
        {
          ...base,
          variants: Variant.resolve({ ...base, package: "@opencode/ai/providers/openai" }).map((item) => ({
            id: item.id,
          })),
        },
      ]
    }),
  )
  return expand(id, routes, new Map([[providerID, models]]), new Map(), providerRoutes) as unknown as OverlayRoute
}
const key = (leaf: OverlayRoute["leaves"][number]) => `${leaf.ref.providerID}/${leaf.ref.id}`
const overlayView = (expanded: OverlayRoute) => expanded.effortOverlays
const measuredReference = (sourcePool: string, sourceTier: Tier, position = "last") => ({
  sourcePool,
  sourceTier,
  position,
  priority: 200,
  source: "d4-trial-7",
  provenance: "measured",
  evidenceDate: "2026-12-05",
  supportedAxes: ["quality", "cost"],
  qualityBand: { status: "measured", value: "within-1-percent" },
  sourceMeasurements: { quality: 0.94, cost: 0.021 },
  sampleCount: 120,
})

describe("D1 keyed effort overlays", () => {
  test("the route schema decodes keyed overlays and evidence-bearing references", () => {
    const decoded = Schema.decodeUnknownSync(ConfigModelRoutes.Route)({
      levels: ["low", "medium", "high"],
      targets: [{ model: "openai/a", effort: rungs("low", "medium", "xhigh") }],
      effort: {
        default: "medium",
        tiers: {
          low: {
            operations: [
              { op: "replace-effort", member: "openai/a", native: "low", priority: 100, source: "D4-trial" },
            ],
            references: [measuredReference("workhorse", "high")],
          },
        },
      },
    })
    expect(decoded.effort).toMatchObject({ default: "medium", tiers: { low: { operations: [{ op: "replace-effort" }] } } })
  })

  test("an empty pool overlay inherits the medium member set and exact medium rung mapping", () => {
    const expanded = expandPools(
      "workhorse",
      new Map([["workhorse", pool([target("fixture-model")])]]),
      ["fixture-model"],
    )

    expect(expanded.leaves).toHaveLength(1)
    expect(expanded.leaves[0]?.effort).toEqual({ low: "medium", medium: "medium", high: "medium" })
    expect(overlayView(expanded)?.pools.get("workhorse")?.tiers.low.origin).toBe("inherited-medium")
    expect(overlayView(expanded)?.pools.get("workhorse")?.tiers.high.origin).toBe("inherited-medium")
  })

  test("a caller-selected composite keeps nested route nodes while resolving its D1 tiers", () => {
    const expanded = expandPools(
      "selector",
      new Map([
        ["inner", { levels: tiers, targets: [target("a", rungs("low", "medium", "xhigh")), target("b")] } as unknown as ConfigModelRoutes.Route],
        ["selector", pool([nestedTarget("inner") as unknown as ReturnType<typeof target>])],
      ]),
      ["a", "b"],
    )

    expect(expanded.leaves.map(key)).toEqual(["openai/a", "openai/b"])
    expect(expanded.leaves[0]?.effort).toEqual({ low: "low", medium: "medium", high: "xhigh" })
    expect(overlayView(expanded)?.pools.get("selector")?.tiers.medium.members.map((member) => member.member)).toEqual([
      "openai/a",
      "openai/b",
    ])
    expect(expanded.nodes[0]?.children[0]?.node).toBeDefined()
  })

  test("a pinned nested route keeps its native rung through the parent medium overlay", () => {
    const expanded = expandPools(
      "selector",
      new Map([
        ["inner", { levels: tiers, targets: [target("fixture-model")] } as unknown as ConfigModelRoutes.Route],
        [
          "selector",
          pool([
            {
              model: { providerID: ModelRoute.PROVIDER_ID, model: "inner", variant: "low" },
            } as unknown as ReturnType<typeof target>,
          ]),
        ],
      ]),
      ["fixture-model"],
    )

    expect(overlayView(expanded)?.pools.get("selector")?.tiers.medium.members.map((member) => member.native)).toEqual([
      "low",
    ])
    expect(expanded.leaves[0]?.ref.variant).toBe("low")
    expect(expanded.leaves[0]?.effort).toEqual({ low: "low", medium: "low", high: "low" })
  })

  test("provider-route members expand to concrete D1 pool keys while keeping the provider group", () => {
    const expanded = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([
            {
              model: { providerID: "openai-plan", model: "fixture-model" },
              effort: rungs("low", "medium", "xhigh"),
            } as unknown as ReturnType<typeof target>,
          ]),
        ],
      ]),
      ["fixture-model"],
      new Map([[
        "openai-plan",
        { providers: ["openai"], selection: "ordered", weights: {} },
      ]]),
    )

    expect(overlayView(expanded)?.pools.get("workhorse")?.tiers.medium.members.map((member) => member.member)).toEqual([
      "openai/fixture-model",
    ])
    expect(expanded.nodes.some((node) => node.providerRoute === "openai-plan")).toBe(true)
  })

  test("a concrete native pin with a legacy remap preserves its effective medium rung", () => {
    const expanded = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([
            {
              model: { providerID: "openai", model: "fixture-model", variant: "medium" },
              variants: { medium: "xhigh" },
              effort: rungs("low", "xhigh", "xhigh"),
            } as unknown as ReturnType<typeof target>,
          ]),
        ],
      ]),
      ["fixture-model"],
    )

    expect(expanded.leaves[0]?.ref.variant).toBe("xhigh")
    expect(expanded.leaves[0]?.effort).toEqual({ low: "xhigh", medium: "xhigh", high: "xhigh" })
  })

  test("legacy nested pins, remaps, and provider-route members derive the exact medium rung", () => {
    const expanded = expandPools(
      "selector",
      new Map([
        [
          "inner",
          {
            levels: tiers,
            targets: [
              { model: model("remapped"), variants: { medium: "low" } },
              { model: { ...model("pinned"), variant: "high" } },
              { model: model("unsupported"), variants: { medium: false } },
              { model: { providerID: "plan", model: "provider-member" } },
            ],
          } as unknown as ConfigModelRoutes.Route,
        ],
        ["selector", pool([nestedTarget("inner") as unknown as ReturnType<typeof target>])],
      ]),
      ["remapped", "pinned", "unsupported", "provider-member"],
      new Map([["plan", { providers: ["openai"], selection: "ordered" as const, weights: {} }]]),
    )

    const resolved = overlayView(expanded)?.pools.get("selector")
    expect(expanded.leaves.map(key)).toEqual([
      "openai/remapped",
      "openai/pinned",
      "openai/unsupported",
      "openai/provider-member",
    ])
    expect(expanded.leaves[1]?.ref.variant).toBe("high")
    expect(expanded.leaves[1]?.effort).toEqual({ low: "high", medium: "high", high: "high" })
    expect(resolved?.tiers.medium.members.map((member) => [member.member, member.native])).toEqual([
      ["openai/remapped", "low"],
      ["openai/pinned", "high"],
      ["openai/unsupported", false],
      ["openai/provider-member", "medium"],
    ])
    for (const tier of ["low", "high"] as const)
      expect(resolved?.tiers[tier].members.map((member) => [member.member, member.native])).toEqual(
        resolved?.tiers.medium.members.map((member) => [member.member, member.native]),
      )
    expect(expanded.nodes[0]?.children[0]?.node).toBeDefined()
    expect(expanded.nodes.some((node) => node.providerRoute === "plan")).toBe(true)
    expect(
      expanded.nodes
        .flatMap((node) => node.children)
        .filter((child) => child.leaf !== undefined)
        .map((child) => child.effort),
    ).toEqual([
      { low: "low", medium: "low", high: "low" },
      undefined,
      { low: false, medium: false, high: false },
      { low: "medium", medium: "medium", high: "medium" },
    ])
  })

  test("shared nested pools resolve deterministically and a nested cycle fails closed", () => {
    const inner = { levels: tiers, targets: [target("a"), target("b")] } as unknown as ConfigModelRoutes.Route
    const other = { levels: tiers, targets: [target("a"), target("c")] } as unknown as ConfigModelRoutes.Route
    const shared = expandPools(
      "selector",
      new Map([
        ["inner", inner],
        ["other", other],
        [
          "selector",
          pool([nestedTarget("inner") as unknown as ReturnType<typeof target>, nestedTarget("other") as unknown as ReturnType<typeof target>]),
        ],
      ]),
      ["a", "b", "c"],
    )
    expect(shared.leaves.map(key)).toEqual(["openai/a", "openai/b", "openai/c"])

    const cycle = expandPools(
      "selector",
      new Map([
        ["loop-a", { levels: tiers, targets: [nestedTarget("loop-b")] } as unknown as ConfigModelRoutes.Route],
        ["loop-b", { levels: tiers, targets: [nestedTarget("loop-a")] } as unknown as ConfigModelRoutes.Route],
        ["selector", pool([nestedTarget("loop-a") as unknown as ReturnType<typeof target>])],
      ]),
      ["a"],
    )
    expect(cycle.leaves).toHaveLength(0)
    expect(cycle.diagnostics.join("\n")).toContain("cycle")
  })

  test("explicit tier operations on a composite route fail closed", () => {
    const expanded = expandPools(
      "selector",
      new Map([
        ["inner", { levels: tiers, targets: [target("a")] } as unknown as ConfigModelRoutes.Route],
        [
          "selector",
          pool([nestedTarget("inner") as unknown as ReturnType<typeof target>], {
            low: {
              operations: [{ op: "set", member: "openai/a", native: "low", priority: 100, source: "test" }],
            },
          }),
        ],
      ]),
      ["a"],
    )
    expect(expanded.leaves).toHaveLength(0)
    expect(expanded.diagnostics.join("\n")).toContain("composite")
  })

  test("keyed add, remove, replace, set and replace-effort preserve stable per-tier ordering", () => {
    const route = pool([target("a"), target("b"), target("c")], {
      low: {
        operations: [
          {
            op: "replace",
            members: [
              { member: "openai/b", model: model("b"), native: "medium" },
              { member: "openai/a", model: model("a"), native: "xhigh" },
            ],
            priority: 400,
            source: "weak-complete-list",
          },
          {
            op: "add",
            member: "openai/d",
            model: model("d"),
            native: "low",
            position: "after:openai/a",
            priority: 300,
            source: "weak-add",
          },
          { op: "set", member: "openai/a", native: "xhigh", priority: 200, source: "measured-set" },
          { op: "remove", member: "openai/d", priority: 100, source: "high-priority-tombstone" },
          { op: "replace-effort", member: "openai/a", native: "low", priority: 100, source: "override-rung" },
        ],
      },
      high: {
        operations: [
          {
            op: "add",
            member: "openai/d",
            model: model("d"),
            native: "high",
            position: "first",
            priority: 100,
            source: "high-first-member",
          },
        ],
      },
    })
    const expanded = expandPools("workhorse", new Map([["workhorse", route]]), ["a", "b", "c", "d"])
    const view = overlayView(expanded)
    const resolved = view?.pools.get("workhorse")

    expect(resolved?.tiers.low.members.map((member) => member.member)).toEqual(["openai/b", "openai/a"])
    expect(resolved?.tiers.low.members.map((member) => member.native)).toEqual(["medium", "low"])
    expect(resolved?.tiers.high.members.map((member) => member.member)).toEqual(["openai/d", "openai/a", "openai/b", "openai/c"])
    const nodeOrder = (tier: Tier) =>
      expanded.nodes[0]?.children
        .flatMap((child) => {
          const rank = child.effortOrder?.[tier]
          const leaf = child.leaf === undefined ? undefined : expanded.leaves[child.leaf]
          return rank === undefined || leaf === undefined ? [] : [{ rank, member: key(leaf) }]
        })
        .sort((left, right) => left.rank - right.rank)
        .map((item) => item.member)
    expect(nodeOrder("low")).toEqual(resolved?.tiers.low.members.map((member) => member.member) ?? [])
    expect(nodeOrder("high")).toEqual(resolved?.tiers.high.members.map((member) => member.member) ?? [])
    expect(new Set(expanded.leaves.map(key)).size).toBe(expanded.leaves.length)
  })

  test("per-tier stable order reaches the runtime route children", () => {
    const expanded = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([target("a"), target("b")], {
            low: {
              operations: [
                {
                  op: "replace",
                  members: [
                    { member: "openai/b", model: model("b"), native: "medium" },
                    { member: "openai/a", model: model("a"), native: "medium" },
                  ],
                  priority: 100,
                  source: "low-order",
                },
              ],
            },
          }),
        ],
      ]),
      ["a", "b"],
    )
    const order = (tier: Tier) =>
      expanded.nodes[0]?.children
        .flatMap((child) => {
          const rank = child.effortOrder?.[tier]
          const leaf = child.leaf === undefined ? undefined : expanded.leaves[child.leaf]
          return rank === undefined || leaf === undefined ? [] : [{ rank, member: key(leaf) }]
        })
        .sort((left, right) => left.rank - right.rank)
        .map((item) => item.member)

    expect(order("low")).toEqual(["openai/b", "openai/a"])
    expect(order("medium")).toEqual(["openai/a", "openai/b"])
  })

  test("dispatch selection follows the requested tier's stable order", () => {
    const expanded = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([target("a"), target("b")], {
            low: {
              operations: [
                {
                  op: "replace",
                  members: [
                    { member: "openai/b", model: model("b"), native: "medium" },
                    { member: "openai/a", model: model("a"), native: "medium" },
                  ],
                  priority: 100,
                  source: "low-order",
                },
              ],
            },
          }),
        ],
      ]),
      ["a", "b"],
    )
    const definition = {
      id: "workhorse",
      targets: expanded.leaves.map((leaf) => leaf.ref),
      targetVariants: [],
      health: ModelRoute.policy(),
      nodes: expanded.nodes,
    } as unknown as ModelRoute.Definition
    const selectedOrder = (variant: Tier) => {
      const supported = new Set(
        overlayView(expanded)?.pools.get("workhorse")?.tiers[variant].members
          .filter((member) => member.native !== false)
          .map((member) => member.member) ?? [],
      )
      const ready = new Set(
        definition.targets.flatMap((target, index) =>
          supported.has(`${target.providerID}/${target.id}`) ? [index] : [],
        ),
      )
      const tried = new Set<number>()
      const selected: string[] = []
      while (tried.size < ready.size) {
        const next = ModelRoute.nextTarget(definition, ready, tried, undefined, false, variant)
        if (next === undefined) break
        selected.push(key(expanded.leaves[next]!))
        tried.add(next)
      }
      return selected
    }

    expect(selectedOrder("low")).toEqual(["openai/b", "openai/a"])
    expect(selectedOrder("medium")).toEqual(["openai/a", "openai/b"])
  })

  test("lower numeric priority wins regardless of config order", () => {
    FastCheck.assert(
      FastCheck.property(
        FastCheck.integer({ min: 1, max: 100 }),
        FastCheck.integer({ min: 1, max: 100 }),
        FastCheck.boolean(),
        (first, second, reverse) => {
          if (first === second) return true
          const setLow = { op: "set", member: "openai/a", native: "xhigh", priority: first, source: "first-source" }
          const setHigh = { op: "replace-effort", member: "openai/a", native: "low", priority: second, source: "second-source" }
          const operations = reverse ? [setHigh, setLow] : [setLow, setHigh]
          const expanded = expandPools(
            "workhorse",
            new Map([["workhorse", pool([target("a")], { low: { operations } })]]),
            ["a"],
          )
          const winner = first < second ? "xhigh" : "low"
          return expanded.leaves[0]?.effort?.low === winner
        },
      ),
      { numRuns: 40 },
    )
  })

  test("conflicting priorities, duplicate keys, dangling anchors, and missing tiers fail closed", () => {
    const conflict = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([target("a")], {
            low: {
              operations: [
                { op: "set", member: "openai/a", native: "low", priority: 100, source: "one" },
                { op: "replace-effort", member: "openai/a", native: "high", priority: 100, source: "two" },
              ],
            },
          }),
        ],
      ]),
      ["a"],
    )
    const duplicate = expandPools(
      "workhorse",
      new Map([["workhorse", pool([target("a"), target("a")])]]),
      ["a"],
    )
    const anchor = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([target("a")], {
            low: {
              operations: [
                {
                  op: "add",
                  member: "openai/b",
                  model: model("b"),
                  native: "low",
                  position: "after:openai/missing",
                  priority: 100,
                  source: "bad-anchor",
                },
              ],
            },
          }),
        ],
      ]),
      ["a", "b"],
    )
    const missingTier = expandPools(
      "workhorse",
      new Map([["workhorse", pool([target("a")], {}, ["medium"])]]),
      ["a"],
    )

    expect(conflict.leaves).toHaveLength(0)
    expect(conflict.diagnostics.join("\n")).toContain("equal-priority")
    expect(duplicate.leaves).toHaveLength(0)
    expect(duplicate.diagnostics.join("\n")).toContain("duplicate medium member")
    expect(anchor.leaves).toHaveLength(0)
    expect(anchor.diagnostics.join("\n")).toContain("anchor")
    expect(missingTier.leaves).toHaveLength(0)
    expect(missingTier.diagnostics.join("\n")).toContain("canonical")
  })

  test("measured cross-pool references import once and preserve provenance; proposed references remain candidates", () => {
    const workhorse = pool([target("a"), target("b")])
    const proposed = pool([target("d")])
    const summit = pool([target("c")], {
      low: {
        references: [
          measuredReference("workhorse", "low"),
          {
            sourcePool: "proposed",
            sourceTier: "high",
            position: "last",
            priority: 300,
            source: "D4-proposal-2",
            provenance: "proposed",
            evidenceDate: "2026-12-05",
            supportedAxes: ["quality"],
            qualityBand: { status: "proposed", value: "candidate" },
          },
        ],
      },
    })
    const expanded = expandPools(
      "summit",
      new Map([
        ["workhorse", workhorse],
        ["proposed", proposed],
        ["summit", summit],
      ]),
      ["a", "b", "c", "d"],
    )
    const low = overlayView(expanded)?.pools.get("summit")?.tiers.low

    expect(low?.members.map((member) => member.member)).toEqual(["openai/c", "openai/a", "openai/b"])
    expect(new Set(expanded.leaves.map(key)).size).toBe(expanded.leaves.length)
    expect(expanded.leaves.map(key)).not.toContain("openai/d")
    expect(low?.references.map((reference) => reference.outcome)).toEqual(["imported", "proposed"])
    expect(low?.references[0]?.reference).toMatchObject({
      sourcePool: "workhorse",
      sourceTier: "low",
      provenance: "measured",
      evidenceDate: "2026-12-05",
      supportedAxes: ["quality", "cost"],
      qualityBand: { status: "measured", value: "within-1-percent" },
      sourceMeasurements: { quality: 0.94, cost: 0.021 },
      sampleCount: 120,
    })
    expect(low?.references[1]?.importedMembers).toEqual([])
  })

  test("measured references require evidence while no-evidence references stay proposed", () => {
    const proposed = Schema.decodeUnknownSync(ConfigModelRoutes.EffortTierReference)({
      sourcePool: "workhorse",
      sourceTier: "high",
      position: "last",
      priority: 100,
      source: "reviewed-candidate",
      provenance: "proposed",
      evidenceDate: "2026-12-05",
      supportedAxes: ["quality"],
      qualityBand: { status: "proposed", value: "candidate" },
    })
    expect(proposed.qualityBand.status).toBe("proposed")
    expect(() =>
      Schema.decodeUnknownSync(ConfigModelRoutes.EffortTierReference)({
        sourcePool: "workhorse",
        sourceTier: "high",
        position: "last",
        priority: 100,
        source: "missing-evidence",
        provenance: "measured",
        evidenceDate: "2026-12-05",
        supportedAxes: ["quality"],
        qualityBand: { status: "measured", value: "within-1-percent" },
      }),
    ).toThrow()
  })

  test("measured references require source measurements while proposals remain candidates", () => {
    const proposed = Schema.decodeUnknownSync(ConfigModelRoutes.EffortTierReference)({
      sourcePool: "workhorse",
      sourceTier: "high",
      position: "last",
      priority: 100,
      source: "reviewed-candidate",
      provenance: "proposed",
      evidenceDate: "2026-12-05",
      supportedAxes: ["quality"],
      qualityBand: { status: "proposed", value: "candidate" },
    })
    expect(proposed.qualityBand.status).toBe("proposed")
    expect(() =>
      Schema.decodeUnknownSync(ConfigModelRoutes.EffortTierReference)({
        sourcePool: "workhorse",
        sourceTier: "high",
        position: "last",
        priority: 100,
        source: "missing-evidence",
        provenance: "measured",
        evidenceDate: "2026-12-05",
        supportedAxes: ["quality"],
        qualityBand: { status: "measured", value: "within-1-percent" },
      }),
    ).toThrow()
  })

  test("cross-pool cycles are rejected and guarded as cycle-skipped at runtime", () => {
    const a = pool([target("a")], {
      low: { references: [measuredReference("b", "high")] },
    })
    const b = pool([target("b")], {
      high: { references: [measuredReference("a", "low")] },
    })
    const expanded = expandPools("a", new Map([["a", a], ["b", b]]), ["a", "b"])
    const view = overlayView(expanded)

    expect(expanded.leaves).toHaveLength(0)
    expect(expanded.diagnostics.join("\n")).toContain("cycle")
    expect(view?.cycleSkipped.length).toBeGreaterThan(0)
  })

  test("a native variant absent from the target model is rejected", () => {
    const expanded = expandPools(
      "workhorse",
      new Map([
        [
          "workhorse",
          pool([target("a")], {
            low: {
              operations: [
                { op: "set", member: "openai/a", native: "not-a-variant", priority: 100, source: "bad-native" },
              ],
            },
          }),
        ],
      ]),
      ["a"],
    )

    expect(expanded.leaves).toHaveLength(0)
    expect(expanded.diagnostics.join("\n")).toContain("native variant")
  })

  test("a model seated at two rungs by a nested round-robin route keeps both seats under an overlay", () => {
    const expanded = expandPools(
      "selector",
      new Map([
        [
          "rr",
          {
            levels: tiers,
            selection: "round-robin",
            targets: [
              { model: { ...model("dual"), variant: "medium" } },
              { model: { ...model("dual"), variant: "high" } },
              target("solo"),
            ],
          } as unknown as ConfigModelRoutes.Route,
        ],
        ["selector", pool([nestedTarget("rr") as unknown as ReturnType<typeof target>])],
      ]),
      ["dual", "solo"],
    )

    const resolved = overlayView(expanded)?.pools.get("selector")
    expect(expanded.diagnostics.join("\n")).not.toContain("duplicate medium member")
    expect(resolved?.tiers.medium.members.map((member) => [member.member, member.native])).toEqual([
      ["openai/dual#medium", "medium"],
      ["openai/dual#high", "high"],
      ["openai/solo", "medium"],
    ])
    // Inherited tiers keep each seat's own medium rung: the multi-rung seat is not
    // collapsed to a single rung at low or high either.
    for (const tier of ["low", "high"] as const)
      expect(resolved?.tiers[tier].members.map((member) => [member.member, member.native])).toEqual(
        resolved?.tiers.medium.members.map((member) => [member.member, member.native]),
      )
    expect(expanded.leaves.map(key)).toEqual(["openai/dual", "openai/dual", "openai/solo"])
    expect(expanded.leaves.slice(0, 2).map((leaf) => leaf.ref.variant)).toEqual(["medium", "high"])
    expect(
      expanded.nodes
        .flatMap((node) => node.children)
        .filter((child) => child.leaf !== undefined)
        .map((child) => child.effort),
    ).toEqual([
      { low: "medium", medium: "medium", high: "medium" },
      { low: "high", medium: "high", high: "high" },
      { low: "low", medium: "medium", high: "xhigh" },
    ])
  })

  test("a shared model reached at different rungs through two nested paths keeps both seats", () => {
    const expanded = expandPools(
      "selector",
      new Map([
        [
          "low-path",
          { levels: tiers, targets: [{ model: { ...model("shared"), variant: "low" } }] } as unknown as ConfigModelRoutes.Route,
        ],
        [
          "high-path",
          { levels: tiers, targets: [{ model: { ...model("shared"), variant: "high" } }] } as unknown as ConfigModelRoutes.Route,
        ],
        [
          "selector",
          pool([
            nestedTarget("low-path") as unknown as ReturnType<typeof target>,
            nestedTarget("high-path") as unknown as ReturnType<typeof target>,
          ]),
        ],
      ]),
      ["shared"],
    )

    const resolved = overlayView(expanded)?.pools.get("selector")
    expect(expanded.diagnostics.join("\n")).not.toContain("duplicate medium member")
    expect(resolved?.tiers.medium.members.map((member) => [member.member, member.native])).toEqual([
      ["openai/shared#low", "low"],
      ["openai/shared#high", "high"],
    ])
    expect(expanded.leaves.map((leaf) => leaf.ref.variant)).toEqual(["low", "high"])
    expect(expanded.leaves.map((leaf) => leaf.effort)).toEqual([
      { low: "low", medium: "low", high: "low" },
      { low: "high", medium: "high", high: "high" },
    ])
  })

  test("exact duplicate seats at the same rung with conflicting tables still fail closed", () => {
    const conflictingNested = expandPools(
      "selector",
      new Map([
        [
          "one",
          { levels: tiers, targets: [target("a", rungs("low", "medium", "xhigh"))] } as unknown as ConfigModelRoutes.Route,
        ],
        [
          "two",
          { levels: tiers, targets: [target("a", rungs("xhigh", "medium", "low"))] } as unknown as ConfigModelRoutes.Route,
        ],
        [
          "selector",
          pool([
            nestedTarget("one") as unknown as ReturnType<typeof target>,
            nestedTarget("two") as unknown as ReturnType<typeof target>,
          ]),
        ],
      ]),
      ["a"],
    )
    expect(conflictingNested.leaves).toHaveLength(0)
    expect(conflictingNested.diagnostics.join("\n")).toContain("duplicate medium member")

    const duplicateDirect = expandPools(
      "workhorse",
      new Map([["workhorse", pool([target("a"), target("a")])]]),
      ["a"],
    )
    expect(duplicateDirect.leaves).toHaveLength(0)
    expect(duplicateDirect.diagnostics.join("\n")).toContain("duplicate medium member")
  })
})
