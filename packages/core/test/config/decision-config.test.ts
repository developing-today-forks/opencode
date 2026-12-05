import { describe, expect, test } from "bun:test"
import { ConfigNormalize } from "@opencode/core/config/normalize"

describe("experimental.decision config", () => {
  test("preserves the decision block through normalization", () => {
    const result = ConfigNormalize.normalize({
      experimental: { decision: { default: "decision-main" } },
    })
    expect(result.type).toBe("normalized")
    if (result.type !== "normalized") throw new Error("expected normalized config")
    expect(result.encoded).toHaveProperty("experimental.decision", { default: "decision-main" })
  })
})
