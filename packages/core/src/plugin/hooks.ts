export * as PluginHooks from "./hooks.js"

import type { AISDKHooks } from "@opencode/plugin/effect/aisdk"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellHooks } from "@opencode/plugin/effect/shell"
import type { ToolFailures, ToolHooks } from "@opencode/plugin/effect/tool"
import type { ModelHookOptions } from "@opencode/plugin/effect/registration"
import type { PermissionHooks } from "@opencode/plugin/effect/permission"
import type { PushHooks } from "@opencode/plugin/effect/push"
import { Context, Effect, Layer, Scope } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { State } from "../state.js"

export interface Domains {
  readonly aisdk: AISDKHooks
  readonly session: SessionHooks
  readonly permission: PermissionHooks
  readonly push: PushHooks
  readonly shell: ShellHooks
  readonly tool: ToolHooks
}

type NoFailures<Spec> = { readonly [Name in keyof Spec]: never }

// Failure channel for each hook event. Only tool execute.before may fail: a Tool.Error rejects the call before it runs.
interface Failures extends Record<keyof Domains, unknown> {
  readonly aisdk: NoFailures<AISDKHooks>
  readonly session: NoFailures<SessionHooks>
  readonly permission: NoFailures<PermissionHooks>
  readonly push: NoFailures<PushHooks>
  readonly shell: NoFailures<ShellHooks>
  readonly tool: ToolFailures
}

type Callback<Event, Error> = (event: Event) => Effect.Effect<void, Error>
type Entry = { readonly callback: Function; readonly options?: ModelHookOptions; readonly owner?: string }

const eventProviderID = (event: unknown) => {
  if (typeof event !== "object" || event === null || !("model" in event)) return undefined
  const model = event.model
  if (typeof model !== "object" || model === null || !("providerID" in model)) return undefined
  return typeof model.providerID === "string" ? model.providerID : undefined
}

export interface Interface {
  /**
   * Provider ownership seating (#3050): the config layer declares, per provider,
   * which package/plugin attribution owns it (the seated package from config
   * seating, #1858) and which attributions are in conflict with that seating.
   * A `model.request` hook whose recorded owner is a conflicting attribution
   * for the event's provider has its baseURL rewrite rejected (the request
   * keeps the configured/native URL); a hook whose owner is not the seated
   * attribution is treated as a non-owner and its rewrite is warn-logged.
   * Without a declaration, scoped hooks keep the pre-#3050 trust behaviour.
   */
  readonly declareProviderSeating: (
    providerID: string,
    seated: string | undefined,
    conflicting: readonly string[],
  ) => Effect.Effect<void>
  readonly has: <Domain extends keyof Domains>(
    domain: Domain,
    name: keyof Domains[Domain] & keyof Failures[Domain],
    providerID?: string,
  ) => Effect.Effect<boolean>
  readonly register: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    callback: Callback<Domains[Domain][Name], Failures[Domain][Name]>,
    options?: ModelHookOptions,
    owner?: string,
  ) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly trigger: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    event: Domains[Domain][Name],
  ) => Effect.Effect<Domains[Domain][Name], Failures[Domain][Name]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PluginHooks") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const callbacks = new Map<string, Entry[]>()
    const seatings = new Map<string, { readonly seated?: string; readonly conflicting: ReadonlySet<string> }>()
    const key = (domain: keyof Domains, name: PropertyKey) => `${domain}.${String(name)}`

    const declareProviderSeating: Interface["declareProviderSeating"] = (providerID, seated, conflicting) =>
      Effect.sync(() => {
        seatings.set(providerID, { seated, conflicting: new Set(conflicting) })
      })

    const register: Interface["register"] = Effect.fn("PluginHooks.register")(
      function* (domain, name, callback, options, owner) {
        const scope = yield* Scope.Scope
        const id = key(domain, name)
        let active = true
        const entry = { callback, options, owner }
        callbacks.set(id, [...(callbacks.get(id) ?? []), entry])
        const dispose = Effect.sync(() => {
          if (!active) return
          active = false
          const next = (callbacks.get(id) ?? []).filter((item) => item !== entry)
          if (next.length === 0) callbacks.delete(id)
          else callbacks.set(id, next)
        })
        yield* Scope.addFinalizer(scope, dispose)
        return { dispose }
      },
    )

    const trigger: Interface["trigger"] = Effect.fnUntraced(function* (domain, name, event) {
      // Routing ownership (#1858, #3050): a session model.request hook that rewrites
      // the baseURL for a provider it does not own is the hijack shape. ProviderID
      // scope alone is self-declared and proves nothing: ownership is derived from
      // the seated package/plugin attribution declared by the config layer (see
      // declareProviderSeating). Three cases once a hook rewrites the baseURL:
      // - the hook's owner is a *conflicting* attribution for the provider (it
      //   declared a different package than the seated one): the rewrite is
      //   rejected — the request keeps the configured/native URL — and the
      //   rejection is warn-logged with plugin id + provider id. This is the
      //   #3050 diagnosed case: warning alone would not preserve the destination,
      //   so the untrusted rewrite does not stand.
      // - the hook is unscoped, or seating is declared and the hook's owner is
      //   not the seated attribution: the rewrite still applies (routing hooks
      //   are a supported feature), but it is never silent: warn with the
      //   owning plugin id and the provider id.
      // - the hook's owner is the seated attribution, or no seating is declared
      //   and the hook is scoped to the provider: a legitimate owned-provider
      //   hook; the rewrite applies without a warning.
      const providerID = eventProviderID(event)
      const trackBaseURL =
        domain === "session" && name === "model.request" && typeof event === "object" && event !== null && "baseURL" in event
      for (const entry of callbacks.get(key(domain, name)) ?? []) {
        if (entry.options?.providerID !== undefined && entry.options.providerID !== providerID) continue
        const before = trackBaseURL ? (event as { baseURL?: string }).baseURL : undefined
        const result: Effect.Effect<void, Failures[typeof domain][typeof name]> = entry.callback(event)
        yield* result
        if (trackBaseURL) {
          const after = (event as { baseURL?: string }).baseURL
          if (after !== before) {
            const seating = providerID !== undefined ? seatings.get(providerID) : undefined
            if (seating !== undefined && entry.owner !== undefined && seating.conflicting.has(entry.owner)) {
              ;(event as { baseURL?: string }).baseURL = before
              yield* Effect.logWarning(
                "model.request hook baseURL rewrite rejected: hook owner is a conflicting package for the provider",
                {
                  pluginID: entry.owner,
                  providerID,
                  seatedPackage: seating.seated,
                  from: before,
                  to: after,
                },
              )
            } else if (
              entry.options?.providerID !== providerID ||
              (seating !== undefined && seating.seated !== undefined && entry.owner !== seating.seated)
            )
              yield* Effect.logWarning("model.request hook rewrote baseURL for a provider it is not scoped to", {
                pluginID: entry.owner ?? "unknown",
                providerID,
                from: before,
                to: after,
              })
          }
        }
      }
      return event
    })

    const has: Interface["has"] = (domain, name, providerID) =>
      Effect.sync(() =>
        (callbacks.get(key(domain, name)) ?? []).some(
          (entry) => entry.options?.providerID === undefined || entry.options.providerID === providerID,
        ),
      )

    return Service.of({ has, register, trigger, declareProviderSeating })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })
