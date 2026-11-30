import { afterEach, describe, expect, test } from "bun:test"
import { ModelRoute } from "@opencode/core/model-route"
import { ModelRouteGranularity } from "@opencode/core/model-route-granularity"

/**
 * Network-forgiven failures never feed the granularity learner (#2962).
 *
 * The learner's documented invariant (model-route-granularity.ts) excludes
 * network-forgiven failures, but the live path observed a network failure
 * when it happened — forgiveness is only judged later, once enough
 * unrelated providers have failed together to trip networkSuspect(). The
 * fix: ModelRoute.failed() marks each network failure's ledger entry when
 * the learner hears it, and the forgiveness sweep retracts the observation
 * for every failure it forgives.
 *
 * The oracle is the acceptance scenario of #2962, run end-to-end through
 * ModelRoute.failed(): two efforts of one model fail with hint.network
 * inside one window, correlated network failures from two other providers
 * then trigger the sweep — repeated over the minimum sample of windows,
 * the model must NOT promote. The control test runs the identical failure
 * shape without the network hint (no sweep, nothing forgiven) and pins
 * that the same windows DO promote, so the forgiveness test cannot pass
 * vacuously.
 */

const GAP = ModelRouteGranularity.WINDOW_GAP_MS + 60_000
const T0 = 1_100_000_000_000

const state = (key: string, scope: "model" | "provider") =>
  ModelRouteGranularity.snapshot().find((item) => item.key === key && item.scope === scope)

describe("granularity learner: network forgiveness retraction (#2962)", () => {
  const policy = ModelRoute.policy({ cooldownMs: 60_000, quotaCooldownMs: 900_000 })

  afterEach(() => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    ModelRouteGranularity.reset()
  })

  test("forgiven network failures never promote: the sweep retracts their learner observations", () => {
    const target = ModelRoute.ref({ providerID: "outage-door", model: "victim-model" })
    for (let window = 0; window < 3; window++) {
      const at = T0 + window * GAP
      // Two efforts of one model fail with network hints inside one window.
      // With only one provider failing, the sweep cannot judge yet, so both
      // failures fall through and feed the learner.
      ModelRoute.failed(target, policy, at, { network: true }, undefined, undefined, undefined, "high")
      ModelRoute.failed(target, policy, at + 1_000, { network: true }, undefined, undefined, undefined, "medium")
      // Correlated network failures from two other providers: the third
      // distinct provider trips networkSuspect() and the sweep forgives
      // every in-window failure, retracting the observations above.
      ModelRoute.failed(
        ModelRoute.ref({ providerID: "other-door", model: "other-model" }),
        policy,
        at + 2_000,
        { network: true },
      )
      ModelRoute.failed(
        ModelRoute.ref({ providerID: "third-door", model: "third-model" }),
        policy,
        at + 3_000,
        { network: true },
      )
      // Forgiveness also cleared the benches the failures planted.
      expect(ModelRoute.cooldownUntil(target, at + 3_000, undefined, "high")).toBe(0)
      expect(ModelRoute.cooldownUntil(target, at + 3_000, undefined, "medium")).toBe(0)
    }
    // A closing ordinary failure opens a fresh window; nothing forgiven may
    // be judged from the episodes before it.
    ModelRoute.failed(target, policy, T0 + 3 * GAP, {}, undefined, undefined, undefined, "high")
    expect(ModelRouteGranularity.modelLevel("outage-door", "victim-model")).toBe("effort")
    const learned = state("outage-door/victim-model", "model")
    expect(learned?.concordantWindows).toBe(0)
    // Every forgiven observation was retracted: only the closing failure's
    // evidence remains.
    expect(learned?.evidence).toBe(1)
    expect(state("other-door/other-model", "model")?.evidence).toBe(0)
  })

  test("control: the same failure shape without forgiveness promotes on concordance", () => {
    const target = ModelRoute.ref({ providerID: "door-evidence", model: "victim-model" })
    for (let window = 0; window < 3; window++) {
      const at = T0 + window * GAP
      ModelRoute.failed(target, policy, at, {}, undefined, undefined, undefined, "high")
      ModelRoute.failed(target, policy, at + 1_000, {}, undefined, undefined, undefined, "medium")
    }
    // The closing row judges the third window.
    ModelRoute.failed(target, policy, T0 + 3 * GAP, {}, undefined, undefined, undefined, "high")
    expect(ModelRouteGranularity.modelLevel("door-evidence", "victim-model")).toBe("model")
    expect(state("door-evidence/victim-model", "model")?.concordantWindows).toBe(3)
  })

  test("bulk rows recorded with an excluded failure class never feed the learner", () => {
    const rows: ModelRouteGranularity.AttemptRow[] = []
    for (let window = 0; window < 3; window++) {
      const at = T0 + window * GAP
      for (const [index, variant] of ["high", "medium"].entries())
        rows.push({
          provider_id: "bulk-door",
          model_id: "bulk-model",
          variant,
          outcome: "failure",
          time_started: at + index * 1_000,
          failure_class: "network-forgiven",
        })
    }
    rows.push({
      provider_id: "bulk-door",
      model_id: "bulk-model",
      variant: "high",
      outcome: "failure",
      time_started: T0 + 3 * GAP,
      failure_class: "network-forgiven",
    })
    ModelRouteGranularity.observeAttemptRows(rows)
    expect(ModelRouteGranularity.modelLevel("bulk-door", "bulk-model")).toBe("effort")
    expect(state("bulk-door/bulk-model", "model")).toBeUndefined()
  })
})
