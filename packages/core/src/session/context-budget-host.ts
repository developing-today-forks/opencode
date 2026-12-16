export * as SessionContextBudgetHost from "./context-budget-host.js"

import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Inventory } from "@opencode/schema/session-context-budget"
import { Cause, Clock, Effect, Option, Schema } from "effect"
import { Flag } from "../flag.js"
import { PluginHooks } from "../plugin/hooks.js"
import { SessionContextBudget } from "./context-budget.js"

const decodeInventory = Schema.decodeUnknownOption(Inventory)

/**
 * A fresh, opt-in request-boundary snapshot. No cache, title/metadata inference, host file access,
 * plugin activation wait or per-child query. The host adapter owns registry access and provenance.
 * Lead approved worker budgets when the host inventory is UNKNOWN; keep UNKNOWN in the receipt,
 * rather than claiming the fallback proves this Session has no controller obligations.
 */
export const load = Effect.fn("SessionContextBudgetHost.load")(function* (input: {
  readonly sessionID: Session.ID
  readonly model: Model.Ref
  readonly override?: SessionContextBudget.Override
}) {
  if (!(yield* Flag.enabled("context_budgets"))) return undefined
  const hooks = yield* PluginHooks.Service
  const event = yield* hooks
    .trigger("session", "experimental.context-budget.inventory", {
      sessionID: input.sessionID,
      model: input.model,
      inventory: { status: "unknown", reason: "host-unavailable" },
    })
    .pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("context budget host inventory failed", { sessionID: input.sessionID }).pipe(
              Effect.as({ inventory: { status: "unknown", reason: "host-hook-failed" } }),
            ),
      ),
    )
  // Plugin callbacks are a runtime boundary even though the SDK provides TypeScript contracts.
  const decoded = decodeInventory(event.inventory)
  const inventory: Inventory = Option.isNone(decoded)
    ? { status: "unknown", reason: "invalid-inventory" }
    : decoded.value.status === "known" && decoded.value.sessionID !== input.sessionID
      ? { status: "unknown", reason: "session-mismatch" }
      : decoded.value
  return {
    inventory,
    policy: SessionContextBudget.resolve({
      model: input.model,
      role: inventory.status === "known" ? inventory.role : undefined,
      override: input.override,
      now: yield* Clock.currentTimeMillis,
    }),
  }
})
