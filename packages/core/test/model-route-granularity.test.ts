import { afterEach, describe, expect, test } from "bun:test"
import { ModelRoute } from "@opencode/core/model-route"
import { ModelRouteGranularity } from "@opencode/core/model-route-granularity"

/**
 * Learned bench granularity (code#10367 design points 3–4).
 *
 * Point 2 seeds a traffic bench's granularity by failure class; points 3–4
 * are the learner over `route_attempt` history that adjusts the seed:
 *
 * - Promotion (point 3): a (provider, model) whose failure windows always
 *   show every tried effort failing together — perfect concordance over a
 *   minimum sample of windows — promotes from effort to model granularity,
 *   so its traffic failures bench the whole model. A provider whose windows
 *   are never model-discordant promotes to provider granularity, feeding
 *   the simultaneity bench per-provider evidence instead of the one global
 *   threshold.
 * - Demotion (point 4): the first success at a finer granularity while a
 *   coarser level stands drops the key back instantly and records the
 *   event. A "100% of the time" claim dies on its first exception.
 *
 * The first describe block exercises the pure learner over recorded
 * `route_attempt` fixtures (the acceptance shape); the second drives the
 * live wiring in model-route.ts — `failed` / `completed` feed it, promoted
 * models bench widened, promoted providers lower the simultaneity
 * threshold, and the state is readable on the route-health surface.
 */

const WINDOW = 30_000
const fail = (providerID: string, model: string, variant: string, time: number): ModelRouteGranularity.Observation => ({
  providerID,
  model,
  variant,
  outcome: "failure",
  time,
})
const serve = (
  providerID: string,
  model: string,
  variant: string,
  time: number,
): ModelRouteGranularity.Observation => ({
  providerID,
  model,
  variant,
  outcome: "success",
  time,
})

/** Three concordant windows for one model at two efforts: both efforts fail
 * together inside each window, windows spaced just past the window length
 * so each closes as the next opens. Returns the time the third window is
 * still open at; a read past its end closes it and promotes. */
const concordantModelWindows = (providerID: string, model: string, start: number) => {
  const observations: ModelRouteGranularity.Observation[] = []
  for (let window = 0; window < 3; window++) {
    const at = start + window * (WINDOW + 1_000)
    observations.push(fail(providerID, model, "xhigh", at), fail(providerID, model, "high", at + 1_000))
  }
  return { observations, thirdWindowStart: start + 2 * (WINDOW + 1_000) }
}

describe("learned granularity over route_attempt fixtures (code#10367 points 3-4)", () => {
  test("promotion effort -> model on perfect concordance over the minimum sample", () => {
    const { observations, thirdWindowStart } = concordantModelWindows("door-a", "luna", 1_000_000)
    const tracker = ModelRouteGranularity.learn(observations)
    // Two windows closed, the third still open: not yet a pattern.
    expect(tracker.modelLevel("door-a", "luna", thirdWindowStart + 2_000)).toBe("effort")
    // The third window closes concordant too: promoted.
    expect(tracker.modelLevel("door-a", "luna", thirdWindowStart + WINDOW + 2_000)).toBe("model")
    const entry = tracker.snapshot().models.find((item) => item.key === "door-a/luna")
    expect(entry?.level).toBe("model")
    expect(entry?.concordantWindows).toBe(3)
    expect(entry?.windows).toBe(3)
    expect(entry?.demotions).toBe(0)
  })

  test("single-effort windows are no evidence: a model tried at one effort never promotes", () => {
    const observations: ModelRouteGranularity.Observation[] = []
    for (let window = 0; window < 5; window++)
      observations.push(fail("door-a", "solo", "xhigh", 2_000_000 + window * (WINDOW + 1_000)))
    const tracker = ModelRouteGranularity.learn(observations)
    expect(tracker.modelLevel("door-a", "solo", 2_000_000 + 5 * (WINDOW + 1_000))).toBe("effort")
    const entry = tracker.snapshot().models.find((item) => item.key === "door-a/solo")
    expect(entry?.concordantWindows).toBe(0)
    expect(entry?.windows).toBe(5)
  })

  test("a success inside a window makes it discordant and zeroes the run", () => {
    const { observations } = concordantModelWindows("door-a", "luna", 3_000_000)
    // Two concordant windows stand; the third window sees high serve.
    const spoiled = observations.slice(0, 4)
    spoiled.push(fail("door-a", "luna", "xhigh", 3_000_000 + 2 * (WINDOW + 1_000)))
    spoiled.push(serve("door-a", "luna", "high", 3_000_000 + 2 * (WINDOW + 1_000) + 500))
    const tracker = ModelRouteGranularity.learn(spoiled)
    const after = tracker.snapshot(3_000_000 + 3 * (WINDOW + 1_000))
    const entry = after.models.find((item) => item.key === "door-a/luna")
    expect(entry?.concordantWindows).toBe(0)
    expect(tracker.modelLevel("door-a", "luna")).toBe("effort")
  })

  test("promotion model -> provider when failures are never model-discordant", () => {
    const observations: ModelRouteGranularity.Observation[] = []
    for (let window = 0; window < 3; window++) {
      const at = 4_000_000 + window * (WINDOW + 1_000)
      observations.push(
        fail("door-b", "luna", "xhigh", at),
        fail("door-b", "haiku", "xhigh", at + 500),
        fail("door-b", "luna", "high", at + 1_000),
        fail("door-b", "haiku", "high", at + 1_500),
      )
    }
    const tracker = ModelRouteGranularity.learn(observations)
    expect(tracker.providerLevel("door-b", 4_000_000 + 2 * (WINDOW + 1_000) + WINDOW + 2_000)).toBe("provider")
    const entry = tracker.snapshot().providers.find((item) => item.key === "door-b")
    expect(entry?.level).toBe("provider")
    expect(entry?.concordantWindows).toBe(3)
  })

  test("demotion on the first discordant success: a promoted model drops to effort instantly", () => {
    const { observations, thirdWindowStart } = concordantModelWindows("door-a", "luna", 5_000_000)
    const tracker = ModelRouteGranularity.learn(observations)
    expect(tracker.modelLevel("door-a", "luna", thirdWindowStart + WINDOW + 2_000)).toBe("model")
    tracker.observe(serve("door-a", "luna", "medium", thirdWindowStart + WINDOW + 3_000))
    // No window needs to close: the counterexample demotes on arrival.
    expect(tracker.modelLevel("door-a", "luna")).toBe("effort")
    const snapshot = tracker.snapshot()
    expect(snapshot.demotions).toEqual([
      { key: "door-a/luna", from: "model", to: "effort", time: thirdWindowStart + WINDOW + 3_000 },
    ])
    const entry = snapshot.models.find((item) => item.key === "door-a/luna")
    expect(entry?.demotions).toBe(1)
    expect(entry?.concordantWindows).toBe(0)
    expect(entry?.lastDemotionAt).toBe(thirdWindowStart + WINDOW + 3_000)
  })

  test("demotion at provider level: one model serving drops the provider back", () => {
    const observations: ModelRouteGranularity.Observation[] = []
    for (let window = 0; window < 3; window++) {
      const at = 6_000_000 + window * (WINDOW + 1_000)
      observations.push(fail("door-b", "luna", "xhigh", at), fail("door-b", "haiku", "xhigh", at + 500))
    }
    const tracker = ModelRouteGranularity.learn(observations)
    const promotedAt = 6_000_000 + 2 * (WINDOW + 1_000) + WINDOW + 2_000
    expect(tracker.providerLevel("door-b", promotedAt)).toBe("provider")
    tracker.observe(serve("door-b", "haiku", "xhigh", promotedAt + 1_000))
    expect(tracker.providerLevel("door-b")).toBe("model")
    expect(tracker.snapshot().demotions).toContainEqual({
      key: "door-b",
      from: "provider",
      to: "model",
      time: promotedAt + 1_000,
    })
  })

  test("stored route_attempt rows classify into observations; non-evidence rows drop out", () => {
    const row = { provider_id: "door-a", model_id: "luna", variant: "xhigh", time_started: 7_000_000 }
    expect(ModelRouteGranularity.observationFromRow({ ...row, outcome: "success" })).toEqual({
      providerID: "door-a",
      model: "luna",
      variant: "xhigh",
      outcome: "success",
      time: 7_000_000,
    })
    expect(ModelRouteGranularity.observationFromRow({ ...row, outcome: "failure", error_status: 400 })).toMatchObject({
      outcome: "failure",
    })
    expect(ModelRouteGranularity.observationFromRow({ ...row, outcome: "timeout" })).toMatchObject({
      outcome: "failure",
    })
    // A quota failure benches at model scope by class already: not evidence.
    expect(
      ModelRouteGranularity.observationFromRow({ ...row, outcome: "failure", error_status: 429, quota: { used: 100 } }),
    ).toBeUndefined()
    // Attempts that never produced a target verdict are not evidence either.
    expect(ModelRouteGranularity.observationFromRow({ ...row, outcome: "hedged-out" })).toBeUndefined()
    expect(ModelRouteGranularity.observationFromRow({ ...row, outcome: "interrupted" })).toBeUndefined()
    expect(ModelRouteGranularity.observationFromRow({ ...row, outcome: "resolution-failure" })).toBeUndefined()
  })
})

describe("learned granularity wired into the bench (code#10367 points 3-4)", () => {
  const policy = ModelRoute.policy({ cooldownMs: 60_000, quotaCooldownMs: 900_000 })

  afterEach(() => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    ModelRoute.setAdjustments([])
  })

  test("a promoted model's traffic failure benches every effort; the first success demotes it", () => {
    const target = ModelRoute.ref({ providerID: "learn-door", model: "concordant-model" })
    const t0 = 7_200_000_000
    // Three concordant windows at the ordinary (traffic) class: xhigh and
    // high fail together in each. Until the third window closes, every
    // bench is the effort's own.
    for (let window = 0; window < 3; window++) {
      const at = t0 + window * (WINDOW + 1_000)
      ModelRoute.failed(target, policy, at, {}, undefined, undefined, undefined, "xhigh")
      ModelRoute.failed(target, policy, at + 1_000, {}, undefined, undefined, undefined, "high")
    }
    expect(ModelRoute.granularityState(t0 + 2 * (WINDOW + 1_000) + 2_000).models[0]?.level).toBe("effort")
    // The next failure closes the third window and promotes the model:
    // this bench lands at model granularity, holding out an effort that
    // has never failed — or been tried — at all.
    const t1 = t0 + 3 * (WINDOW + 1_000)
    ModelRoute.failed(target, policy, t1, {}, undefined, undefined, undefined, "medium")
    expect(ModelRoute.cooldownUntil(target, t1, undefined, "low")).toBe(t1 + 60_000)
    const widened = ModelRoute.activeBenches(t1).find(
      (item) => item.providerID === "learn-door" && item.until === t1 + 60_000,
    )
    expect(widened?.variant).toBeUndefined()
    expect(widened?.reason).toBe("failure")
    expect(ModelRoute.granularityState(t1).models[0]?.level).toBe("model")
    // Point 4: one success at any effort demotes the key instantly, and
    // the success ends the widened bench like any pool bench.
    ModelRoute.completed(
      target,
      policy,
      { firstTokenMs: 10, responseMs: 20, tokensPerSecond: 100 },
      t1 + 1_000,
      undefined,
      undefined,
      undefined,
      "medium",
    )
    const state = ModelRoute.granularityState(t1 + 1_000)
    expect(state.models[0]?.level).toBe("effort")
    expect(state.demotions).toEqual([
      { key: "learn-door/concordant-model", from: "model", to: "effort", time: t1 + 1_000 },
    ])
    // Demoted, the next traffic failure is the effort's own bench again.
    // (Well past every earlier bench's expiry; xhigh's is its fourth
    // consecutive failure, so the ladder's capped 120s, not the 60s base.)
    const t2 = t1 + 200_000
    ModelRoute.failed(target, policy, t2, {}, undefined, undefined, undefined, "xhigh")
    expect(ModelRoute.cooldownUntil(target, t2, undefined, "xhigh")).toBe(t2 + 120_000)
    expect(ModelRoute.cooldownUntil(target, t2, undefined, "high")).toBe(0)
  })

  test("a promoted provider feeds the simultaneity bench: one cooling model holds out its sibling", () => {
    const quick = ModelRoute.policy({ cooldownMs: 10_000, quotaCooldownMs: 900_000 })
    const luna = ModelRoute.ref({ providerID: "wide-door", model: "luna" })
    const haiku = ModelRoute.ref({ providerID: "wide-door", model: "haiku" })
    const t0 = 7_300_000_000
    // Window 1: both models fail together (one effort each — the model
    // keys learn nothing, the provider key sees two models down together).
    ModelRoute.failed(luna, quick, t0, {}, undefined, undefined, undefined, "xhigh")
    ModelRoute.failed(haiku, quick, t0 + 500, {}, undefined, undefined, undefined, "xhigh")
    // Control, before any promotion: luna cooling alone does not hold out
    // haiku once haiku's own short bench has expired (global threshold 2).
    ModelRoute.failed(luna, quick, t0 + WINDOW + 1_000, {}, undefined, undefined, undefined, "xhigh")
    expect(ModelRoute.coolingDown(haiku, t0 + WINDOW + 2_000)).toBe(false)
    ModelRoute.failed(haiku, quick, t0 + WINDOW + 2_000, {}, undefined, undefined, undefined, "xhigh")
    // Window 3 completes the sample.
    ModelRoute.failed(luna, quick, t0 + 2 * (WINDOW + 1_000), {}, undefined, undefined, undefined, "xhigh")
    ModelRoute.failed(haiku, quick, t0 + 2 * (WINDOW + 1_000) + 500, {}, undefined, undefined, undefined, "xhigh")
    // The next luna failure closes window 3 and promotes the provider.
    // By then haiku's own window-3 bench (its third consecutive, 40s on
    // the x2 ladder) has expired, yet haiku reads as cooling on luna's
    // evidence alone — threshold 1 for this provider, at luna's bench
    // length (its fourth consecutive, 80s).
    const t1 = t0 + 110_000
    ModelRoute.failed(luna, quick, t1, {}, undefined, undefined, undefined, "xhigh")
    expect(ModelRoute.granularityState(t1).providers[0]?.level).toBe("provider")
    expect(ModelRoute.coolingDown(haiku, t1)).toBe(true)
    expect(ModelRoute.cooldownUntil(haiku, t1)).toBe(t1 + 80_000)
  })
})
