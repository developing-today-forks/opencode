import { describe, expect, test } from "bun:test"
import FastCheck from "fast-check"
import { exceeded, METRICS, strictest, type LimitSource } from "@opencode/core/model-tier-limits"
import { ModelRoute } from "@opencode/core/model-route"

describe("D1 member and tier token limits", () => {
  const cap = FastCheck.option(FastCheck.integer({ min: 1, max: 1_000_000 }), { nil: undefined })
  const source = FastCheck.record({
    input: cap,
    output: cap,
    cache: cap,
    total: cap,
  })
  const minimum = (sources: readonly LimitSource[], metric: (typeof METRICS)[number]) => {
    const values = sources.map((item) => item[metric]).filter((value): value is number => value !== undefined)
    return values.length === 0 ? undefined : Math.min(...values)
  }
  const consistent = (sources: readonly LimitSource[]) => {
    const input = minimum(sources, "input")
    const cache = minimum(sources, "cache")
    return input === undefined || cache === undefined || cache <= input
  }
  const validSources = FastCheck.array(source, { maxLength: 20 }).filter((items) =>
    consistent(items as LimitSource[]),
  )

  test("each effective metric is the minimum positive known bound and preserves unknowns", () => {
    FastCheck.assert(
      FastCheck.property(validSources, (sources) => {
        const limits = strictest(...(sources as LimitSource[]))
        for (const metric of METRICS) {
          const known = sources.map((item) => item[metric]).filter((item): item is number => item !== undefined)
          expect(limits[metric]).toBe(known.length === 0 ? null : Math.min(...known))
        }
      }),
    )
  })

  test("adding or tightening caps cannot increase an effective metric", () => {
    FastCheck.assert(
      FastCheck.property(validSources, source, (sources, added) => {
        const all = [...sources, added] as LimitSource[]
        if (!consistent(all)) {
          expect(() => strictest(...all)).toThrow("cache limit cannot exceed input limit")
          return
        }
        const before = strictest(...(sources as LimitSource[]))
        const after = strictest(...all)
        for (const metric of METRICS) {
          if (before[metric] !== null) expect(after[metric]).toBeLessThanOrEqual(before[metric]!)
          else if (added[metric] !== undefined) expect(after[metric]).toBe(added[metric])
          else expect(after[metric]).toBeNull()
        }
      }),
    )
  })

  test("rejects non-positive caps and inconsistent cache bounds", () => {
    expect(() => strictest({ input: 0 })).toThrow("input limit must be a positive integer or null")
    expect(() => strictest({ output: -1 })).toThrow("output limit must be a positive integer or null")
    expect(() => strictest({ input: 100, cache: 101 })).toThrow("cache limit cannot exceed input limit")
  })

  test("unknown request sizes do not gate, while a known total over cap does", () => {
    const limits = strictest({ input: 100, output: 64, total: 120 })
    expect(exceeded({ total: undefined }, limits)).toEqual([])
    expect(exceeded({ total: 120 }, limits)).toEqual([])
    expect(exceeded({ total: 121 }, limits)).toEqual(["total"])
    expect(limits.cache).toBeNull()
  })

  test("requestTokens is checked against the selected member's selected tier total", () => {
    const limits = (total: number | null) => ({ input: null, output: null, cache: null, total })
    const definition = {
      id: "pool",
      targets: [
        ModelRoute.ref({ providerID: "door-a", model: "model-a" }),
        ModelRoute.ref({ providerID: "door-b", model: "model-b" }),
      ],
      targetVariants: [{}, {}],
      targetTierLimits: [
        { low: limits(80), medium: limits(200) },
        { low: limits(160), medium: limits(160) },
      ],
      health: ModelRoute.policy(),
      nodes: [{ selection: "ordered" as const, weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] }],
    } as unknown as ModelRoute.Definition

    expect(ModelRoute.overLimit(definition, 0, 100, "low")).toBe(true)
    expect(ModelRoute.overLimit(definition, 1, 100, "low")).toBe(false)
    expect(ModelRoute.overLimit(definition, 0, 100, "medium")).toBe(false)
    expect(ModelRoute.overLimit(definition, 0, undefined, "low")).toBe(false)
  })
})
