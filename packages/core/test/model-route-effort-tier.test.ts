import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigModelRoutes } from "@opencode/schema/config/model-routes"
import { ModelRouteExpansion } from "@opencode/core/model-route-expansion"

const rungs = (low: string | false | { omitted: true }, medium: string | false | { omitted: true }, high: string | false | { omitted: true }) => ({
  low,
  medium,
  high,
})

describe("D1 canonical effort tiers", () => {
  test("the target schema records exact variants and explicit omission separately from unsupported", () => {
    const decoded = Schema.decodeUnknownSync(ConfigModelRoutes.Target)({
      model: "openai/gpt-5.6",
      effort: rungs("low", "medium", "xhigh"),
    })
    expect(decoded).toMatchObject({ effort: { low: "low", medium: "medium", high: "xhigh" } })

    const omitted = Schema.decodeUnknownSync(ConfigModelRoutes.Target)({
      model: "custom/no-effort-parameter",
      effort: rungs({ omitted: true }, { omitted: true }, false),
    })
    expect(omitted).toMatchObject({ effort: { low: { omitted: true }, medium: { omitted: true }, high: false } })
  })

  test("normalizes only the four compatibility aliases to high", () => {
    expect(["xhigh", "max", "ultra", "fast"].map(ModelRouteExpansion.canonicalEffortTier)).toEqual([
      "high",
      "high",
      "high",
      "high",
    ])
    expect(ModelRouteExpansion.canonicalEffortTier("  HIGH ")).toBe("high")
    expect(ModelRouteExpansion.canonicalEffortTier("extreme")).toBeUndefined()
  })

  test("resolves one model through two doors to each door's exact native rung", () => {
    const members = [
      {
        door: "openai",
        model: "gpt-5.6",
        variants: ["low", "medium", "high", "xhigh"],
        effort: rungs("low", "medium", "xhigh"),
      },
      {
        door: "openai-compatible",
        model: "gpt-5.6",
        variants: ["low", "medium", "high"],
        effort: rungs("low", "medium", "high"),
      },
    ] as const

    expect(ModelRouteExpansion.resolveEffortTier(members, "high")).toMatchObject({
      _tag: "resolved",
      tier: "high",
      members: [
        { door: "openai", model: "gpt-5.6", nativeVariant: "xhigh" },
        { door: "openai-compatible", model: "gpt-5.6", nativeVariant: "high" },
      ],
    })
    expect(ModelRouteExpansion.resolveEffortTier(members, "max")).toMatchObject({
      _tag: "resolved",
      tier: "high",
      members: [
        { door: "openai", nativeVariant: "xhigh" },
        { door: "openai-compatible", nativeVariant: "high" },
      ],
    })
    expect(ModelRouteExpansion.resolveEffortTier(members, "medium")).toMatchObject({
      _tag: "resolved",
      tier: "medium",
      members: [
        { door: "openai", model: "gpt-5.6", nativeVariant: "medium" },
        { door: "openai-compatible", model: "gpt-5.6", nativeVariant: "medium" },
      ],
    })
  })

  test("records explicit unsupported members while retaining supported members", () => {
    const result = ModelRouteExpansion.resolveEffortTier(
      [
        {
          door: "openai",
          model: "gpt-5.6",
          variants: ["low", "medium", "high", "xhigh"],
          effort: rungs("low", "medium", "xhigh"),
        },
        {
          door: "openai-compatible",
          model: "gpt-5.6",
          variants: ["low", "medium", "high"],
          effort: rungs(false, "medium", "high"),
        },
      ],
      "low",
    )
    expect(result).toMatchObject({
      _tag: "resolved",
      members: [{ door: "openai", nativeVariant: "low" }],
      skipped: [{ _tag: "unsupported-tier", door: "openai-compatible", model: "gpt-5.6", tier: "low" }],
    })
  })

  test("treats omitted parameters as supported and rejects an all-unsupported or unknown tier", () => {
    const noParameter = [{
      door: "custom",
      model: "no-effort-parameter",
      variants: [],
      effort: rungs({ omitted: true }, { omitted: true }, false),
    }] as const
    expect(ModelRouteExpansion.resolveEffortTier(noParameter, "medium")).toMatchObject({
      _tag: "resolved",
      members: [{ door: "custom", model: "no-effort-parameter", nativeVariant: undefined, nativeParameter: "omitted" }],
      skipped: [],
    })
    expect(ModelRouteExpansion.resolveEffortTier(noParameter, "high")).toMatchObject({
      _tag: "unsupported-tier",
      tier: "high",
      skipped: [{ door: "custom", model: "no-effort-parameter", reason: "explicitly-unsupported" }],
    })
    expect(ModelRouteExpansion.resolveEffortTier(noParameter, "extreme")).toMatchObject({
      _tag: "unsupported-tier",
      requested: "extreme",
      reason: "unknown-tier",
    })
  })
})
