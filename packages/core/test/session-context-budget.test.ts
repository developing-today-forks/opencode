import { describe, expect, test } from "bun:test"
import { SessionContextBudget } from "../src/session/context-budget"

// Oracle: Drewry/Lead's approved 2026-12-15 policy, plus GitHub's dated published
// input tier literals. These expectations are not generated from the implementation.
const model = (id: string, providerID = "github-copilot") => ({ id, providerID })
const policy = (id: string, role?: SessionContextBudget.Role) =>
  SessionContextBudget.resolve({ model: model(id), role, now: 1_000 })
const decision = (id: string, tokens: number, role?: SessionContextBudget.Role) =>
  SessionContextBudget.decide({ policy: policy(id, role), tokens })

describe("working budget, not model failure", () => {
  test("approved Haiku cheap band and headroom", () => {
    expect(policy("claude-haiku-5.5")).toMatchObject({ soft: 70_000, hard: 80_000, refresh: 85_000, price: 100_000 })
    expect(decision("claude-haiku-5.5", 69_999).state).toBe("normal")
    expect(decision("claude-haiku-5.5", 70_000).state).toBe("soft")
    expect(decision("claude-haiku-5.5", 80_000).state).toBe("hard")
    expect(decision("claude-haiku-5.5", 85_000).state).toBe("refresh")
    for (const tokens of [99_999, 100_000, 100_001, 133_000]) {
      expect(decision("claude-haiku-5.5", tokens).state).toBe("refresh")
    }
    expect(decision("claude-haiku-5.5", 100_000).reason).toBe("price-boundary")
  })

  test.each(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.1-sol"])("exact 272k boundaries on %s", (id) => {
    expect(policy(id).price).toBe(272_000)
    for (const tokens of [271_999, 272_000, 272_001]) expect(decision(id, tokens).state).toBe("refresh")
    expect(decision(id, 272_000).reason).toBe("price-boundary")
  })

  test("large Sol workers prepare earlier, not merely warn beyond 272k", () => {
    expect(policy("gpt-6.1-sol")).toMatchObject({ soft: 100_000, hard: 130_000, refresh: 150_000 })
    expect(decision("gpt-6.1-sol", 149_999).state).toBe("hard")
    expect(decision("gpt-6.1-sol", 150_000).state).toBe("refresh")
    expect(decision("gpt-6.1-sol", 500_000).state).toBe("refresh")
  })

  test.each(["claude-sonnet-5.5", "claude-opus-5.5"])(
    "higher orchestrator working budget without fabricating a price tier on %s",
    (id) => {
      expect(policy(id)).toMatchObject({ soft: 80_000, hard: 90_000, refresh: 100_000 })
      expect(policy(id).price).toBeUndefined()
      for (const role of [{ lead: true }, { programLead: true }, { ownWorkChildren: 1 }, { ownWorkChildren: 3 }]) {
        expect(policy(id, role)).toMatchObject({ soft: 180_000, hard: 200_000, refresh: 200_000 })
        expect(decision(id, 179_999, role).state).toBe("normal")
        expect(decision(id, 180_000, role).state).toBe("soft")
        expect(decision(id, 199_999, role).state).toBe("soft")
        expect(decision(id, 200_000, role).state).toBe("refresh")
      }
      expect(policy(id, { lead: false, programLead: false, ownWorkChildren: 0 }).refresh).toBe(100_000)
    },
  )

  test("controller identity never exempts a cheap Haiku leaf from its own price guard", () => {
    expect(policy("claude-haiku-5.5", { lead: true, ownWorkChildren: 3 }).refresh).toBe(85_000)
    expect(policy("gpt-6.1-sol", { programLead: true }).refresh).toBe(150_000)
  })

  test("older Luna version is 200k, not a family-substring 272k", () => {
    expect(policy("gpt-5.6-luna").price).toBe(200_000)
    expect(decision("gpt-5.6-luna", 200_000).reason).toBe("price-boundary")
    expect(policy("claude-haiku-4.5").price).toBeUndefined()
    expect(
      SessionContextBudget.resolve({ model: model("claude-haiku-5.5", "another-provider"), now: 1_000 }).price,
    ).toBeUndefined()
  })

  test("projection reserves pending tool results and uncertainty before the normal next call", () => {
    expect(
      SessionContextBudget.decide({
        policy: policy("claude-haiku-5.5"),
        tokens: 68_000,
        additional: 16_000,
        uncertainty: 2_000,
      }),
    ).toEqual({
      state: "refresh",
      projected: 86_000,
      reason: "working-budget",
    })
    expect(
      SessionContextBudget.decide({ policy: policy("claude-haiku-5.5"), tokens: 80_000, additional: 30_000 }).reason,
    ).toBe("price-boundary")
  })

  test("unknown/invalid measurement is not a healthy zero or a thrown session failure", () => {
    for (const tokens of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(SessionContextBudget.decide({ policy: policy("gpt-6.1-sol"), tokens })).toEqual({
        state: "unknown",
        reason: "measurement-unavailable",
      })
    }
    expect(SessionContextBudget.decide({ policy: policy("gpt-6.1-sol"), tokens: 0 }).state).toBe("normal")
  })
})

describe("audited same-model exception semantics", () => {
  const override: SessionContextBudget.Override = {
    model: model("gpt-6.1-sol"),
    version: 1,
    actor: "lead",
    reason: "approved larger worker",
    expiresAt: 2_000,
    tokens: 260_000,
  }
  test("working exception retains published protection and does not change model identity", () => {
    const selected = model("gpt-6.1-sol")
    const resolved = SessionContextBudget.resolve({ model: selected, override, now: 1_000 })
    expect(resolved).toMatchObject({
      soft: 208_000,
      hard: 234_000,
      refresh: 260_000,
      price: 272_000,
      priceException: false,
    })
    expect(selected).toEqual({ providerID: "github-copilot", id: "gpt-6.1-sol" })
  })
  test("unapproved above-price exception is bounded strictly below the line", () => {
    const resolved = SessionContextBudget.resolve({
      model: model("claude-haiku-5.5"),
      override: { ...override, model: model("claude-haiku-5.5") },
      now: 1_000,
    })
    expect(resolved.refresh).toBe(99_999)
    expect(SessionContextBudget.decide({ policy: resolved, tokens: 100_000 }).reason).toBe("price-boundary")
  })
  test("explicit separately authorized price exception is auditable policy, not a model switch", () => {
    const resolved = SessionContextBudget.resolve({
      model: model("claude-haiku-5.5"),
      override: { ...override, model: model("claude-haiku-5.5"), allowPriceIncrease: true },
      now: 1_000,
    })
    expect(resolved).toMatchObject({ refresh: 260_000, price: 100_000, priceException: true })
    expect(SessionContextBudget.decide({ policy: resolved, tokens: 110_000 }).state).toBe("normal")
  })
  test("same-model approval never follows a route alias onto a different serving leaf", () => {
    // Oracle: approval is for the exact provider/model, not a family or route membership.
    for (const selected of [
      model("claude-haiku-5.5"),
      model("gpt-6.1-terra"),
      model("gpt-6-luna"),
      model("gpt-6.1-sol", "another-provider"),
      model("workhorse", "opencode-route"),
    ]) {
      expect(SessionContextBudget.resolve({ model: selected, override, now: 1_000 })).toEqual(
        SessionContextBudget.resolve({ model: selected, now: 1_000 }),
      )
      expect(
        SessionContextBudget.resolve({
          model: selected,
          override: { ...override, allowPriceIncrease: true },
          now: 1_000,
        }).priceException,
      ).toBe(false)
    }
  })
  test("missing clock evidence cannot make an expiring approval permanent", () => {
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(SessionContextBudget.resolve({ model: model("gpt-6.1-sol"), override, now })).toEqual(
        policy("gpt-6.1-sol"),
      )
    }
  })
  test("expired or malformed records preserve the normal policy", () => {
    for (const record of [
      { ...override, expiresAt: 1_000 },
      { ...override, actor: " " },
      { ...override, reason: "" },
      { ...override, tokens: Number.NaN },
      { ...override, tokens: 0 },
      { ...override, version: 0 },
    ])
      expect(SessionContextBudget.resolve({ model: model("gpt-6.1-sol"), override: record, now: 1_000 })).toEqual(
        policy("gpt-6.1-sol"),
      )
  })
})

test("generated invariant: crossing a known price band always requests refresh, never failure/normal/warning-only", () => {
  // Deterministic generated inputs against literal published boundaries; not a snapshot of implementation output.
  let seed = 0x5e5510
  for (const [id, threshold] of [
    ["claude-haiku-5.5", 100_000],
    ["gpt-6-luna", 272_000],
    ["gpt-6.1-terra", 272_000],
    ["gpt-6.1-sol", 272_000],
  ] as const) {
    for (let i = 0; i < 2_500; i++) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      expect(decision(id, threshold + (seed % 1_000_000)).state).toBe("refresh")
    }
  }
})
