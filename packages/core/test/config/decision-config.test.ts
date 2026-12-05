import { describe, expect, test } from "bun:test"
import { ConfigDecision } from "@opencode/core/config/decision"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Option, Schema } from "effect"

// Oracle: issue #20086's D5-S01 acceptance and the canonical defaults in D5 §2.4.
function normalized(input: unknown) {
  const result = ConfigNormalize.normalize(input)
  expect(result.type).toBe("normalized")
  if (result.type !== "normalized") throw new Error("expected normalized config")
  return result
}

describe("experimental.decision config", () => {
  test("preserves the decision block through normalization", () => {
    const result = normalized({
      experimental: { decision: { default: "decision-main" } },
    })
    expect(result.encoded).toHaveProperty("experimental.decision", { default: "decision-main" })
  })

  test("keeps the V1 path untouched when the decision block is absent", () => {
    const result = Schema.decodeUnknownSync(Info)(normalized({ model: "openai/gpt-6-luna" }).encoded)
    expect(result.model).toMatchObject({ providerID: "openai", model: "gpt-6-luna" })
    expect(result.experimental?.decision).toBeUndefined()
  })

  test("merges canonical defaults with partial nested settings", () => {
    const config = Schema.decodeUnknownSync(Info)(
      normalized({
        experimental: {
          decision: {
            default: "decision-main",
            cloudflare: { neurons_per_utc_day: 2000 },
            fallback_pools: { low: "decision-low" },
            default_answers: {
              q1: { type: "noul", noul: 1 },
              q2: { type: "choice", choice: "criterion-a" },
              q3: { type: "score", score: 2 },
            },
          },
        },
      }).encoded,
    ).experimental?.decision
    expect(config).toBeDefined()
    if (!config) throw new Error("expected decision config")
    expect(ConfigDecision.withDefaults(config)).toEqual({
      default: "decision-main",
      default_answers: {
        q1: { type: "noul", noul: 1 },
        q2: { type: "choice", choice: "criterion-a" },
        q3: { type: "score", score: 2 },
      },
      cloudflare: { enabled: false, neurons_per_utc_day: 2000, paid_neuron_cap: null },
      lean: { delta: 0.05, step: 0.01 },
      fallback_pools: { low: "decision-low", medium: "workhorse", high: "summit" },
      max_tries: 2,
      max_repairs_per_answer: 1,
    })
  })

  test("reports malformed values and fails fast on invalid lean bounds or route references", () => {
    const missingDefault = normalized({ experimental: { decision: { max_tries: 1 } } })
    expect(
      missingDefault.diagnostics.some(
        (item) => item.path.join(".") === "experimental.decision" && item.message.includes("default"),
      ),
    ).toBe(true)

    const invalid = normalized({
      experimental: {
        decision: {
          default: "decision-main",
          cloudflare: { neurons_per_utc_day: 0 },
          lean: { delta: -0.1, step: 0.02 },
          max_tries: 3,
          max_repairs_per_answer: 2,
          default_answers: {
            q1: { type: "choice", choice: 1 },
            q2: { type: "score", score: -1 },
          },
        },
      },
    })
    const diagnostic = invalid.diagnostics.find((item) => item.path.join(".") === "experimental.decision")
    expect(diagnostic).toBeDefined()
    expect(diagnostic?.message).toContain("max_tries")
    expect(diagnostic?.message).toContain('"max_tries":3')
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(ConfigExperimental.Decision)({
          default: "decision-main",
          cloudflare: { neurons_per_utc_day: 0 },
          lean: { delta: -0.1, step: 0.02 },
          max_tries: 3,
          max_repairs_per_answer: 2,
          default_answers: {
            q1: { type: "choice", choice: 1 },
            q2: { type: "score", score: -1 },
          },
        }),
      ),
    ).toBe(true)

    const config = ConfigDecision.withDefaults({
      default: "missing-default",
      lean: { delta: 0.01, step: 0.02 },
      fallback_pools: { low: "missing-low" },
    })
    expect(() => ConfigDecision.validateRoutes(config, new Set(["workhorse", "summit"]))).toThrow(
      "experimental.decision.lean.step 0.02 exceeds lean.delta 0.01",
    )
    expect(() =>
      ConfigDecision.validateRoutes(
        { ...config, lean: { delta: 0.05, step: 0.01 } },
        new Set(["workhorse", "summit"]),
      ),
    ).toThrow('experimental.decision.default route "missing-default" does not exist')
    expect(() =>
      ConfigDecision.validateRoutes(
        { ...config, default: "workhorse", lean: { delta: 0.05, step: 0.01 } },
        new Set(["workhorse", "summit"]),
      ),
    ).toThrow('experimental.decision.fallback_pools.low route "missing-low" does not exist')
  })
})
