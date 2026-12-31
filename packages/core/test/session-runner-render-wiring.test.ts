import { afterEach, describe, expect, test } from "bun:test"
import { languageModel } from "../../ai/test/lib/model"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AIError, HttpContext, ai, StreamEvent } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { TestLLM } from "../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { ModelPlan } from "@opencode/core/model-plan"
import { ModelRoute } from "@opencode/core/model-route"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionRunnerRenderCard as RenderCard } from "@opencode/core/session/runner/render-card"
import { SessionRunnerRenderWiring as Wiring } from "@opencode/core/session/runner/render-wiring"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Layer } from "effect"
import fc from "fast-check"
import { testEffect } from "./lib/effect"

/**
 * Live wiring for the render-card seam (opencode#2384 slices 2–3):
 * the runner-level decisions and plan-store application that consume
 * the seam module, driven here with a fake render tool — the result
 * shape the OpenChamber host returns — so no live host is needed.
 */

// Some integration cases use the runner's default plan path. Refuse before any
// write if the preload was bypassed, which once leaked test choices into live routing.
const home = process.env.OPENCODE_TEST_HOME
if (!home || Global.Path.data !== path.join(home, ".local", "share", "opencode"))
  throw new Error("Render wiring tests require an isolated test home and data directory")

const tempDirs: Array<string> = []
const tempDataDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-wiring-"))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const seedStore = (dataDir: string) => {
  const now = "2026-11-14T00:00:00Z"
  let store = ModelPlan.emptyStore()
  store = ModelPlan.setModel(store, "deepseek/deepseek-chat", { tier: "cheap" }, now)
  store = ModelPlan.setModel(store, "anthropic/claude-sonnet-5", { tier: "standard" }, now)
  store = ModelPlan.setModel(store, "anthropic/claude-opus-4-8", { tier: "frontier" }, now)
  store = ModelPlan.setModel(store, "openai/gpt-5.1", { tier: "standard" }, now)
  ModelPlan.writeStore(store, dataDir)
  return store
}

const hostResult = (answer: unknown) => JSON.stringify({ ok: true, action: "render.page", data: { answer } })
const catalog = [
  "deepseek/deepseek-chat",
  "anthropic/claude-sonnet-5",
  "anthropic/claude-opus-4-8",
  "openai/gpt-5.1",
].map(Model.Ref.parse)

describe("card inputs from the plan store", () => {
  test("tiers come one per tier, in tier order", () => {
    const store = seedStore(tempDataDir())
    expect(Wiring.tiersFromStore(store, catalog)).toEqual([
      { tier: "cheap", model: "deepseek/deepseek-chat" },
      { tier: "standard", model: "anthropic/claude-sonnet-5" },
      { tier: "frontier", model: "anthropic/claude-opus-4-8" },
    ])
    expect(Wiring.tiersFromStore(ModelPlan.emptyStore(), catalog)).toEqual([])
  })

  // Oracle: every offered model is executable in this Location, retains its recorded
  // tier, and every executable tier is represented exactly once in tier order.
  test("tier choices are restricted to the execution catalog", () => {
    const tiers: ModelPlan.Tier[] = ["cheap", "standard", "frontier"]
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({ id: fc.nat(), tier: fc.constantFrom("cheap", "standard", "frontier"), available: fc.boolean() }),
          { selector: (entry) => entry.id, minLength: 1, maxLength: 30 },
        ),
        (entries) => {
          const store: ModelPlan.Store = {
            ...ModelPlan.emptyStore(),
            models: Object.fromEntries(
              entries.map((entry) => [
                `test/model-${entry.id}`,
                { tier: entry.tier, updatedAt: "2026-12-14T00:00:00Z" },
              ]),
            ),
          }
          const available = entries.filter((entry) => entry.available).map((entry) => `test/model-${entry.id}`)
          const choices = Wiring.tiersFromStore(store, available.map(Model.Ref.parse))
          expect(choices.map((choice) => choice.tier)).toEqual(
            tiers.filter((tier) => entries.some((entry) => entry.available && entry.tier === tier)),
          )
          for (const choice of choices) {
            expect(available).toContain(choice.model)
            expect(store.models[choice.model]?.tier).toBe(choice.tier)
          }
        },
      ),
      { numRuns: 1_000 },
    )
  })

  test("fallback actions derive switch, downgrade, and wait from the store", () => {
    const store = seedStore(tempDataDir())
    const wall: RenderCard.QuotaWall = { providerID: "anthropic", modelID: "claude-sonnet-5" }
    expect(Wiring.fallbackActionsFor(store, wall)).toEqual([
      { kind: "switch-provider", provider: "deepseek", tier: "standard" },
      { kind: "downgrade-tier", provider: "anthropic", tier: "cheap" },
      { kind: "wait-for-reset", provider: "anthropic", tier: "standard" },
    ])
  })

  test("fallback actions are undefined when a kind cannot be derived", () => {
    const now = "2026-11-14T00:00:00Z"
    let store = ModelPlan.emptyStore()
    store = ModelPlan.setModel(store, "deepseek/deepseek-chat", { tier: "cheap" }, now)
    // The walled model is already cheap: no downgrade exists, so no card.
    expect(Wiring.fallbackActionsFor(store, { providerID: "deepseek", modelID: "deepseek-chat" })).toBeUndefined()
    // No second provider anywhere: no switch exists, so no card.
    store = ModelPlan.setModel(store, "anthropic/claude-sonnet-5", { tier: "standard" }, now)
    const only = ModelPlan.setModel(ModelPlan.emptyStore(), "anthropic/claude-sonnet-5", { tier: "standard" }, now)
    expect(Wiring.fallbackActionsFor(only, { providerID: "anthropic", modelID: "claude-sonnet-5" })).toBeUndefined()
  })
})

describe("wall directive latch (#2468)", () => {
  test("a wall whose actions cannot be derived does not stay latched; a later wall can offer again", () => {
    // The thin-store setup the fallback card exists to rescue: the
    // plan store cannot supply the card's actions yet.
    const dataDir = tempDataDir()
    const sessionID = "ses_render_wiring_wall_latch"
    Wiring.clearSession(sessionID)
    const wall: RenderCard.QuotaWall = { providerID: "anthropic", modelID: "claude-sonnet-5" }
    Wiring.offerWall(sessionID, wall)
    expect(Wiring.wallDirective(sessionID, wall, dataDir)).toBeUndefined()
    // No card was built, so no wall stays offered: the next wall in
    // this session is not suppressed by a latch nothing can settle.
    expect(Wiring.offeredWall(sessionID)).toBeUndefined()
    // Once the store gains the inputs, a second wall offers again and
    // its directive is built; that wall stays latched for its answer.
    seedStore(dataDir)
    Wiring.offerWall(sessionID, wall)
    expect(Wiring.wallDirective(sessionID, wall, dataDir)).toBeDefined()
    expect(Wiring.offeredWall(sessionID)).toBeDefined()
    Wiring.clearSession(sessionID)
  })
})

describe("chooser directive", () => {
  // Oracle: no interactive chooser is offered where nobody can answer; skipping
  // must not latch it, so a later interactive turn can still ask exactly once.
  test("does not offer or latch an interactive tier chooser for unattended work", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_unattended"
    Wiring.clearSession(sessionID)
    const input = { sessionID, toolNames: [RenderCard.RENDER_TOOL_NAME], routeBare: true, dataDir, catalog }
    expect(Wiring.chooserDirective({ ...input, unattended: true })).toBeUndefined()
    expect(Wiring.chooserDirective({ ...input, unattended: false })).toContain("Select Execution Tier")
    Wiring.clearSession(sessionID)
  })

  test("fires once for a bare route with the render tool, then latches", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_chooser"
    Wiring.clearSession(sessionID)
    const first = Wiring.chooserDirective({
      sessionID,
      toolNames: ["bash", RenderCard.RENDER_TOOL_NAME],
      routeBare: true,
      dataDir,
      catalog,
    })
    expect(first).toContain(RenderCard.RENDER_TOOL_NAME)
    expect(first).toContain("Select Execution Tier")
    expect(
      Wiring.chooserDirective({
        sessionID,
        toolNames: [RenderCard.RENDER_TOOL_NAME],
        routeBare: true,
        dataDir,
        catalog,
      }),
    ).toBeUndefined()
    Wiring.clearSession(sessionID)
  })

  test("does not fire without the tool, without a bare route, or without tiered models", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_chooser_gates"
    Wiring.clearSession(sessionID)
    expect(
      Wiring.chooserDirective({ sessionID, toolNames: ["bash"], routeBare: true, dataDir, catalog }),
    ).toBeUndefined()
    expect(
      Wiring.chooserDirective({
        sessionID,
        toolNames: [RenderCard.RENDER_TOOL_NAME],
        routeBare: false,
        dataDir,
        catalog,
      }),
    ).toBeUndefined()
    expect(
      Wiring.chooserDirective({
        sessionID,
        toolNames: [RenderCard.RENDER_TOOL_NAME],
        routeBare: true,
        dataDir: tempDataDir(),
        catalog,
      }),
    ).toBeUndefined()
    Wiring.clearSession(sessionID)
  })

  // Oracle: unavailable stored models cannot create an interactive routing request;
  // skipping the card leaves the session eligible once a real candidate loads.
  test("unavailable tiers do not offer or latch a chooser", () => {
    const dataDir = tempDataDir()
    const store = seedStore(dataDir)
    const sessionID = "ses_render_wiring_unavailable"
    Wiring.clearSession(sessionID)
    const input = { sessionID, toolNames: [RenderCard.RENDER_TOOL_NAME], routeBare: true, dataDir }
    expect(Wiring.chooserDirective({ ...input, catalog: [] })).toBeUndefined()
    expect(Wiring.chooserAsked(sessionID)).toBe(false)
    expect(ModelPlan.readStore(dataDir)).toEqual(store)
    expect(Wiring.chooserDirective({ ...input, catalog })).toContain("Select Execution Tier")
    Wiring.clearSession(sessionID)
  })
})

describe("answer application through the plan store", () => {
  test("a tier-choice answer sets the model's tier and records a user note", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_tier"
    Wiring.clearSession(sessionID)
    const applied = Wiring.applyToolResult({
      sessionID,
      result: hostResult({ tier: "frontier", model: "openai/gpt-5.1" }),
      dataDir,
      now: "2026-11-14T01:00:00Z",
    })
    expect(applied?.answer.type).toBe("tier-choice")
    expect(ModelPlan.readStore(dataDir).models["openai/gpt-5.1"]?.tier).toBe("frontier")
    const notes = ModelPlan.readNotes({ modelID: "openai/gpt-5.1" }, dataDir)
    expect(notes.notes).toHaveLength(1)
    expect(notes.notes[0]?.source).toBe("user")
    expect(notes.notes[0]?.text).toContain("Tier chooser answer")
    Wiring.clearSession(sessionID)
  })

  test("a tier-choice refuses to overwrite unreadable plan entries (#3013)", () => {
    const dataDir = tempDataDir()
    const store = seedStore(dataDir)
    const plansPath = path.join(dataDir, "plans.json")
    fs.writeFileSync(
      plansPath,
      JSON.stringify({
        version: store.version,
        plans: [
          ...store.plans,
          {
            id: "broken-plan",
            providerID: "openai",
            label: "Broken",
            coverage: "subscription",
            quotas: [],
            status: "bogus-status",
            createdAt: "2026-11-14T00:00:00Z",
            updatedAt: "2026-11-14T00:00:00Z",
          },
        ],
        models: store.models,
        pools: store.pools,
      }),
    )
    const before = fs.readFileSync(plansPath, "utf8")
    const sessionID = "ses_render_wiring_tier_choice_skipped_plan"
    Wiring.clearSession(sessionID)

    expect(() =>
      Wiring.applyToolResult({
        sessionID,
        result: hostResult({ tier: "frontier", model: "openai/gpt-5.1" }),
        dataDir,
        now: "2026-11-14T01:00:00Z",
      }),
    ).toThrow("broken-plan")
    expect(fs.readFileSync(plansPath, "utf8")).toBe(before)
    Wiring.clearSession(sessionID)
  })

  test("a quota-fallback switch answer records the note and returns the switch instruction", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_switch"
    Wiring.clearSession(sessionID)
    const wall: RenderCard.QuotaWall = {
      providerID: "anthropic",
      modelID: "claude-sonnet-5",
      resetAt: Date.UTC(2026, 10, 15),
    }
    Wiring.offerWall(sessionID, wall)
    const applied = Wiring.applyToolResult({
      sessionID,
      result: hostResult({ action: "fallback", provider: "openai", tier: "standard" }),
      dataDir,
      now: "2026-11-14T01:00:00Z",
    })
    expect(applied?.instruction).toEqual({ kind: "switch", providerID: "openai", tier: "standard" })
    expect(ModelPlan.readNotes({ providerID: "openai" }, dataDir).notes[0]?.source).toBe("user")
    // The answer settles the offered wall.
    expect(Wiring.offeredWall(sessionID)).toBeUndefined()
    Wiring.clearSession(sessionID)
  })

  test("a quota-fallback answer naming the walled provider/tier is a wait for the reset", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_wait"
    Wiring.clearSession(sessionID)
    const resetAt = Date.UTC(2026, 10, 15)
    Wiring.offerWall(sessionID, { providerID: "anthropic", modelID: "claude-sonnet-5", resetAt })
    const applied = Wiring.applyToolResult({
      sessionID,
      result: hostResult({ action: "fallback", provider: "anthropic", tier: "standard" }),
      dataDir,
      now: "2026-11-14T01:00:00Z",
    })
    expect(applied?.instruction).toEqual({ kind: "wait", until: resetAt })
    Wiring.clearSession(sessionID)
  })

  test("a wait answer parses against the card tier when the walled model has no store entry (F1)", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_wait_no_store_entry"
    Wiring.clearSession(sessionID)
    const resetAt = Date.UTC(2026, 10, 15)
    // The walled model is not in the plan store, so the card was built
    // with the "standard" fallback tier; the wait answer names it.
    const wall: RenderCard.QuotaWall = { providerID: "anthropic", modelID: "claude-unlisted-1", resetAt }
    Wiring.offerWall(sessionID, wall)
    expect(Wiring.wallDirective(sessionID, wall, dataDir)).toBeDefined()
    const applied = Wiring.applyToolResult({
      sessionID,
      result: hostResult({ action: "fallback", provider: "anthropic", tier: "standard" }),
      dataDir,
      now: "2026-11-14T01:00:00Z",
    })
    expect(applied?.instruction).toEqual({ kind: "wait", until: resetAt })
    // The wait is also the pending application the runner loop drains (F3).
    expect(Wiring.takePendingApplication(sessionID)).toEqual({ instruction: { kind: "wait", until: resetAt } })
    expect(Wiring.takePendingApplication(sessionID)).toBeUndefined()
    Wiring.clearSession(sessionID)
  })

  test("a tier-choice answer leaves the chosen model as the pending application (F2)", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_tier_pending"
    Wiring.clearSession(sessionID)
    const applied = Wiring.applyToolResult({
      sessionID,
      result: hostResult({ tier: "frontier", model: "openai/gpt-5.1" }),
      dataDir,
      now: "2026-11-14T01:00:00Z",
    })
    expect(applied?.modelChoice).toEqual({ tier: "frontier", model: "openai/gpt-5.1" })
    expect(Wiring.takePendingApplication(sessionID)).toEqual({
      modelChoice: { tier: "frontier", model: "openai/gpt-5.1" },
    })
    expect(Wiring.takePendingApplication(sessionID)).toBeUndefined()
    Wiring.clearSession(sessionID)
  })

  test("a switch answer leaves its instruction as the pending application (F3)", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_switch_pending"
    Wiring.clearSession(sessionID)
    Wiring.offerWall(sessionID, {
      providerID: "anthropic",
      modelID: "claude-sonnet-5",
      resetAt: Date.UTC(2026, 10, 15),
    })
    Wiring.applyToolResult({
      sessionID,
      result: hostResult({ action: "fallback", provider: "openai", tier: "standard" }),
      dataDir,
      now: "2026-11-14T01:00:00Z",
    })
    expect(Wiring.takePendingApplication(sessionID)).toEqual({
      instruction: { kind: "switch", providerID: "openai", tier: "standard" },
    })
    // The switch target resolves through the plan store.
    expect(Wiring.modelForProviderTier(ModelPlan.readStore(dataDir), "openai", "standard")).toBe("openai/gpt-5.1")
    expect(Wiring.modelForProviderTier(ModelPlan.readStore(dataDir), "openai", "frontier")).toBeUndefined()
    Wiring.clearSession(sessionID)
  })

  test("chat answers and answerless results change nothing", () => {
    const dataDir = tempDataDir()
    seedStore(dataDir)
    const sessionID = "ses_render_wiring_apply_none"
    Wiring.clearSession(sessionID)
    const chat = Wiring.applyToolResult({
      sessionID,
      result: hostResult({ answered: false, reason: "chat" }),
      dataDir,
    })
    expect(chat?.answer.type).toBe("chat")
    expect(
      Wiring.applyToolResult({ sessionID, result: JSON.stringify({ ok: false, error: "nope" }), dataDir }),
    ).toBeUndefined()
    expect(ModelPlan.readNotes({}, dataDir).notes).toHaveLength(0)
    Wiring.clearSession(sessionID)
  })
})

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node, FileAccess.node]),
      [
        Bus.node.replace(Bus.configured({ persist: true })),
        Location.node.replace(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make("/project") }))),
      ],
    ),
    TestLLM.layer(),
  ),
)

const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
  },
]
const limit = { context: 100_000, output: 1_000 }

const setupStep = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const steps = yield* SessionStep.make.pipe(
    Effect.provide(
      Layer.mock(Snapshot.Service)({
        capture: () => Effect.succeed(undefined),
        files: () => Effect.succeed([]),
      }),
    ),
  )
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  return steps
})

const insertSession = (sessionID: Session.ID, slug: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug, directory: "/project", version: "test" })
      .run()
  })

describe("live step wiring", () => {
  it.effect(
    "a quota failure with exhausted failover ends in the quota-wall state when the render tool is present",
    () =>
      Effect.gen(function* () {
        ModelRoute.resetHealth()
        const llm = yield* TestLLM.Test
        const steps = yield* setupStep
        const sessionID = Session.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        yield* insertSession(sessionID, "render-wall")
        const primary = SessionRunnerModel.resolved(
          languageModel({ id: "primary", provider: "openai", api: OpenAIChat.api }),
          { capabilities, cost, limit },
        )
        const model = SessionRunnerModel.resolved(primary.model, {
          capabilities,
          cost,
          limit,
          routing: {
            routeID: Model.ID.make("render-wall-route"),
            target: primary.ref,
            attempts: 1,
            policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
            fallback: () => Effect.succeed(undefined),
          },
        })
        yield* llm.push(
          TestLLM.failAfter(new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) })),
        )
        const result = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID,
            assistantMessageID,
            agent: Agent.defaultID,
            model,
            toolNames: ["bash", RenderCard.RENDER_TOOL_NAME],
            prepared: {
              retry: () => Effect.void,
              request: ai.request({ model: model.model, prompt: "Check the service" }),
              options: {},
              executeTool: () => Effect.die("not used"),
            },
            retry: () => Effect.succeed({ retry: false as const }),
            recoverContinuation: true,
            recoverOverflow: Effect.succeed(false),
            recoverSignature: Effect.succeed(false),
          })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(true)
        if (Exit.isSuccess(result)) {
          expect(result.value._tag).toBe("QuotaWall")
          if (result.value._tag === "QuotaWall") {
            expect(result.value.wall.providerID).toBe("openai")
            expect(result.value.wall.modelID).toBe("primary")
          }
        }
        // The wall is offered exactly once: a second identical failure falls through as before.
        expect(Wiring.offeredWall(sessionID)).toBeDefined()
        Wiring.clearSession(sessionID)
      }),
  )

  it.effect("the same quota failure without the render tool keeps the bare-error ending", () =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      const llm = yield* TestLLM.Test
      const steps = yield* setupStep
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      yield* insertSession(sessionID, "render-wall-absent")
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: OpenAIChat.api }),
        { capabilities, cost, limit },
      )
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("render-wall-route"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => Effect.succeed(undefined),
        },
      })
      yield* llm.push(
        TestLLM.failAfter(new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) })),
      )
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: () => Effect.succeed({ retry: false as const }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      expect(Exit.isSuccess(result) && result.value._tag === "QuotaWall").toBe(false)
      expect(Wiring.offeredWall(sessionID)).toBeUndefined()
    }),
  )

  // Oracle: code#12228 done-when — a 429 whose stated reset is far out, with
  // no other door in the route, ends the session with the structured wall
  // error instead of wedging: no retry sleep is scheduled in-lane and no
  // second attempt is spent against the walled door. The retry stub models
  // the policy granting the stated wait (fifteen minutes), which before the
  // wall ending became the in-lane sleep that froze sessions (#10085).
  it.effect(
    "a 429 with a far-out stated reset and no failover candidate ends in the quota-wall state instead of an in-lane retry",
    () =>
      Effect.gen(function* () {
        ModelRoute.resetHealth()
        const llm = yield* TestLLM.Test
        const steps = yield* setupStep
        const sessionID = Session.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        yield* insertSession(sessionID, "wall-ending")
        const primary = SessionRunnerModel.resolved(
          languageModel({ id: "primary", provider: "openai", api: OpenAIChat.api }),
          { capabilities, cost, limit },
        )
        const model = SessionRunnerModel.resolved(primary.model, {
          capabilities,
          cost,
          limit,
          routing: {
            routeID: Model.ID.make("wall-ending-route"),
            target: primary.ref,
            attempts: 1,
            policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
            fallback: () => Effect.succeed(undefined),
          },
        })
        yield* llm.push(
          TestLLM.failAfter(
            new AIError({
              reason: new AIError.RateLimit({
                message: "Rate limit reached; slow down",
                retryAfterMs: 900_000,
                http: new HttpContext({ url: "https://mock.invalid/openai/primary", status: 429, headers: {} }),
              }),
            }),
          ),
        )
        const before = Date.now()
        const result = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID,
            assistantMessageID,
            agent: Agent.defaultID,
            model,
            toolNames: ["bash", RenderCard.RENDER_TOOL_NAME],
            prepared: {
              retry: () => Effect.void,
              request: ai.request({ model: model.model, prompt: "Check the service" }),
              options: {},
              executeTool: () => Effect.die("not used"),
            },
            retry: () => Effect.succeed({ retry: true as const, attempt: 2, delay: 900_000 }),
            recoverContinuation: true,
            recoverOverflow: Effect.succeed(false),
            recoverSignature: Effect.succeed(false),
          })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(true)
        if (Exit.isSuccess(result)) {
          // The structured wall ending, not a Retry outcome: the runner only
          // sleeps on Retry, so no in-lane wait was scheduled.
          expect(result.value._tag).toBe("QuotaWall")
          if (result.value._tag === "QuotaWall") {
            // Re-launchable: the wall names the door and its reset.
            expect(result.value.wall.providerID).toBe("openai")
            expect(result.value.wall.modelID).toBe("primary")
            expect(Math.abs((result.value.wall.resetAt ?? 0) - (before + 900_000))).toBeLessThan(10_000)
          }
        }
        // Exactly one attempt reached the walled door.
        expect(yield* llm.requests()).toHaveLength(1)
        expect(Wiring.offeredWall(sessionID)).toBeDefined()
        Wiring.clearSession(sessionID)
      }),
  )

  // Oracle: code#12228 done-when — the same no-candidate wall without the
  // render tool ends promptly on the bare error (the ending a quota wall
  // already gets there), never as an in-lane retry sleep.
  it.effect("the same far-out 429 without the render tool ends promptly instead of retrying in-lane", () =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      const llm = yield* TestLLM.Test
      const steps = yield* setupStep
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      yield* insertSession(sessionID, "wall-ending-absent")
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: OpenAIChat.api }),
        { capabilities, cost, limit },
      )
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("wall-ending-route"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => Effect.succeed(undefined),
        },
      })
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({
            reason: new AIError.RateLimit({
              message: "Rate limit reached; slow down",
              retryAfterMs: 900_000,
              http: new HttpContext({ url: "https://mock.invalid/openai/primary", status: 429, headers: {} }),
            }),
          }),
        ),
      )
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: () => Effect.succeed({ retry: true as const, attempt: 2, delay: 900_000 }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      // A failure ending (the bare provider error), not a Retry outcome.
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* llm.requests()).toHaveLength(1)
      expect(Wiring.offeredWall(sessionID)).toBeUndefined()
    }),
  )

  // Oracle: code#12228 — only wall-length waits end the step; a 429 whose
  // stated wait is short keeps the in-lane retry it has today, render tool
  // or not, so a transient throttle still recovers inside the turn.
  it.effect("a 429 with a short stated wait and no failover candidate still retries in-lane", () =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      const llm = yield* TestLLM.Test
      const steps = yield* setupStep
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      yield* insertSession(sessionID, "wall-ending-short")
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: OpenAIChat.api }),
        { capabilities, cost, limit },
      )
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("wall-ending-route"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => Effect.succeed(undefined),
        },
      })
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({
            reason: new AIError.RateLimit({
              message: "Rate limit reached; slow down",
              retryAfterMs: 5_000,
              http: new HttpContext({ url: "https://mock.invalid/openai/primary", status: 429, headers: {} }),
            }),
          }),
        ),
      )
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          toolNames: ["bash", RenderCard.RENDER_TOOL_NAME],
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: () => Effect.succeed({ retry: true as const, attempt: 2, delay: 5_000 }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result)) {
        expect(result.value._tag).toBe("Retry")
        if (result.value._tag === "Retry") expect(result.value.decision.delay).toBe(5_000)
      }
      expect(Wiring.offeredWall(sessionID)).toBeUndefined()
      Wiring.clearSession(sessionID)
    }),
  )

  it.effect("a real render tool result is parsed and applied through the plan store during the step", () =>
    Effect.gen(function* () {
      const previous = ModelPlan.readStore()
      yield* Effect.addFinalizer(() => Effect.sync(() => ModelPlan.writeStore(previous)))
      const llm = yield* TestLLM.Test
      const steps = yield* setupStep
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      yield* insertSession(sessionID, "render-apply")
      const model = SessionRunnerModel.resolved(
        languageModel({ id: "chooser-model", provider: "test", api: OpenAIChat.api }),
        { capabilities, cost, limit },
      )
      const chosenModel = `test/render-wiring-choice-${sessionID}`
      yield* llm.push(
        TestLLM.complete(
          {
            reason: "stop",
            usage: {
              inputTokens: 15,
              outputTokens: 6,
              nonCachedInputTokens: 10,
              cacheReadInputTokens: 3,
              cacheWriteInputTokens: 2,
              reasoningTokens: 2,
            },
          },
          StreamEvent.toolCall({ id: "call-render", name: RenderCard.RENDER_TOOL_NAME, input: {} }),
        ),
      )
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          toolNames: [RenderCard.RENDER_TOOL_NAME],
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Choose a tier" }),
            options: {},
            executeTool: () =>
              Effect.succeed({
                content: [
                  {
                    type: "text" as const,
                    text: hostResult({ tier: "frontier", model: chosenModel }),
                  },
                ],
              }),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 2, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      expect(Exit.isSuccess(result)).toBe(true)
      // The application landed in the plan store the resolver reads (default data dir).
      expect(ModelPlan.readStore().models[chosenModel]?.tier).toBe("frontier")
      const notes = ModelPlan.readNotes({ modelID: chosenModel })
      expect(notes.notes.at(-1)?.source).toBe("user")
    }),
  )
})
