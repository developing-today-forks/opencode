import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionContextBudgetHost } from "@opencode/core/session/context-budget-host"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Inventory } from "@opencode/schema/session-context-budget"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"

const it = testEffect(
  Layer.merge(AppNodeBuilder.build(PluginHooks.node), Flag.testLayer([], { overrides: "context_budgets" })),
)
const input = {
  sessionID: Session.ID.make("ses_budget_inventory"),
  model: Model.Ref.make({ providerID: Provider.ID.make("github-copilot"), id: Model.ID.make("claude-opus-5.5") }),
}
const known = (role = { lead: false, programLead: false, ownWorkChildren: 0 }) =>
  ({
    status: "known",
    sessionID: input.sessionID,
    source: "host-registry",
    version: "registry-1",
    role,
  }) satisfies Inventory

// Oracle: Lead's approved 2026-12-15 boundary contract: UNKNOWN by default, worker fallback,
// no inherited role, explicit per-query registry evidence, no broadened price authorization.
describe("context budget host boundary", () => {
  it.effect("missing host is UNKNOWN, not a claim that the session is a worker", () =>
    Effect.gen(function* () {
      const snapshot = yield* SessionContextBudgetHost.load(input)
      expect(snapshot?.inventory).toEqual({ status: "unknown", reason: "host-unavailable" })
      expect(snapshot?.policy).toMatchObject({ soft: 80_000, hard: 90_000, refresh: 100_000 })
    }),
  )

  it.effect("the flag is opt-in and disabling it does not call the host", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let calls = 0
      yield* hooks.register("session", "experimental.context-budget.inventory", () =>
        Effect.sync(() => {
          calls++
        }),
      )
      expect(
        yield* SessionContextBudgetHost.load(input).pipe(
          Effect.provide(Flag.testLayer([], { overrides: "-context_budgets" })),
        ),
      ).toBeUndefined()
      expect(calls).toBe(0)
    }),
  )

  it.effect("each authoritative controller role gets the approved 180/200 budget", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let role = { lead: false, programLead: false, ownWorkChildren: 0 }
      yield* hooks.register("session", "experimental.context-budget.inventory", (event) =>
        Effect.sync(() => {
          expect(event.sessionID).toBe(input.sessionID)
          expect(event.model).toEqual(input.model)
          event.inventory = known(role)
        }),
      )
      for (const controller of [
        { lead: true, programLead: false, ownWorkChildren: 0 },
        { lead: false, programLead: true, ownWorkChildren: 0 },
        { lead: false, programLead: false, ownWorkChildren: 3 },
      ]) {
        role = controller
        const snapshot = yield* SessionContextBudgetHost.load(input)
        expect(snapshot?.inventory).toEqual(known(role))
        expect(snapshot?.policy).toMatchObject({ soft: 180_000, hard: 200_000, refresh: 200_000 })
      }
      role = { lead: false, programLead: false, ownWorkChildren: 0 }
      expect((yield* SessionContextBudgetHost.load(input))?.policy.refresh).toBe(100_000)
    }),
  )

  it.effect("a parent's or fork source's role is not authority for this session", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "experimental.context-budget.inventory", (event) =>
        Effect.sync(() => {
          event.inventory = {
            ...known({ lead: true, programLead: true, ownWorkChildren: 3 }),
            sessionID: Session.ID.make("ses_parent"),
          }
        }),
      )
      const snapshot = yield* SessionContextBudgetHost.load(input)
      expect(snapshot?.inventory).toEqual({ status: "unknown", reason: "session-mismatch" })
      expect(snapshot?.policy.refresh).toBe(100_000)
    }),
  )

  it.effect("partial or malformed host evidence remains UNKNOWN, not controller authority", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let supplied: unknown
      yield* hooks.register("session", "experimental.context-budget.inventory", (event) =>
        Effect.sync(() => {
          const uncheckedEvent: { inventory?: unknown } = event
          uncheckedEvent.inventory = supplied
        }),
      )
      const fixtures = [
        undefined,
        null,
        {},
        { status: "known", lead: true },
        { status: "known", sessionID: input.sessionID, source: "host", version: "1", role: { lead: true } },
        { ...known(), source: " " },
        { ...known(), version: "" },
        { ...known(), role: { lead: false, programLead: false, ownWorkChildren: -1 } },
        { ...known(), role: { lead: false, programLead: false, ownWorkChildren: 0.5 } },
      ]
      expect(fixtures.length).toBeGreaterThan(0)
      for (const fixture of fixtures) {
        supplied = fixture
        const snapshot = yield* SessionContextBudgetHost.load(input)
        expect(snapshot?.inventory).toEqual({ status: "unknown", reason: "invalid-inventory" })
        expect(snapshot?.policy.refresh).toBe(100_000)
      }
    }),
  )

  it.effect("host failures remain explicit UNKNOWN without failing the session", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "experimental.context-budget.inventory", () => Effect.die("host unavailable"))
      const snapshot = yield* SessionContextBudgetHost.load(input)
      expect(snapshot?.inventory).toEqual({ status: "unknown", reason: "host-hook-failed" })
      expect(snapshot?.policy.refresh).toBe(100_000)
    }),
  )

  it.effect("interruption is propagated, not mistaken for a host outage", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "experimental.context-budget.inventory", () => Effect.interrupt)
      const exit = yield* SessionContextBudgetHost.load(input).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
    }),
  )

  it.effect("roles cannot waive a different serving model's price protection", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const models: Model.Ref[] = []
      yield* hooks.register("session", "experimental.context-budget.inventory", (event) =>
        Effect.sync(() => {
          models.push(event.model)
          event.inventory = known({ lead: true, programLead: false, ownWorkChildren: 3 })
        }),
      )
      const selected = Model.Ref.make({ providerID: input.model.providerID, id: Model.ID.make("claude-haiku-5.5") })
      const snapshot = yield* SessionContextBudgetHost.load({ ...input, model: selected })
      expect(models).toEqual([selected])
      expect(snapshot?.policy).toMatchObject({ refresh: 85_000, price: 100_000, priceException: false })
    }),
  )

  it.effect("a scoped override works with UNKNOWN role inventory but grants no host role", () =>
    Effect.gen(function* () {
      const snapshot = yield* SessionContextBudgetHost.load({
        ...input,
        override: {
          model: input.model,
          version: 1,
          actor: "lead",
          reason: "temporary controller budget",
          expiresAt: Number.MAX_SAFE_INTEGER,
          tokens: 200_000,
        },
      })
      expect(snapshot?.inventory.status).toBe("unknown")
      expect(snapshot?.policy.refresh).toBe(200_000)
    }),
  )
})

test("host inventory has one canonical browser-safe schema with UNKNOWN distinct from known zero", () => {
  // Oracle: absence is UNKNOWN; only explicit, complete registry evidence is known zero.
  const decode = Schema.decodeUnknownSync(Inventory)
  const encode = Schema.encodeSync(Inventory)
  expect(encode(decode({ status: "unknown", reason: "host-unavailable" }))).toEqual({
    status: "unknown",
    reason: "host-unavailable",
  })
  expect(decode(known())).toEqual(known())
  expect(Schema.is(Inventory)({ status: "known", sessionID: input.sessionID, source: "host", version: "1" })).toBe(
    false,
  )
})
