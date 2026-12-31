export * as PluginHooks from "./hooks.js"

import type { AISDKHooks } from "@opencode/plugin/effect/aisdk"
import type { SessionHooks, SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { ShellHooks } from "@opencode/plugin/effect/shell"
import type { ToolFailures, ToolHooks } from "@opencode/plugin/effect/tool"
import type { ModelHookOptions } from "@opencode/plugin/effect/registration"
import type { PermissionHooks } from "@opencode/plugin/effect/permission"
import type { PushHooks } from "@opencode/plugin/effect/push"
import { Context, Effect, Layer, Scope } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Config } from "../config.js"
import { seating } from "./provider/configured.js"
import { SessionHookMessage } from "../session/hook-message.js"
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

const MESSAGE_HOOKS = new Set<PropertyKey>(["context", "compaction", "generate", "title"])

type Callback<Event, Error> = (event: Event) => Effect.Effect<void, Error>
type Entry = {
  readonly callback: Function
  readonly options?: ModelHookOptions
  readonly owner?: string
  readonly ownerPackage?: string
  readonly trustedBuiltin?: boolean
}

const eventProviderID = (event: unknown) => {
  if (typeof event !== "object" || event === null || !("model" in event)) return undefined
  const model = event.model
  if (typeof model !== "object" || model === null || !("providerID" in model)) return undefined
  return typeof model.providerID === "string" ? model.providerID : undefined
}

export interface Interface {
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
    ownerPackage?: string,
    trustedBuiltin?: boolean,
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
    const key = (domain: keyof Domains, name: PropertyKey) => `${domain}.${String(name)}`

    const register: Interface["register"] = Effect.fn("PluginHooks.register")(
      function* (domain, name, callback, options, owner, ownerPackage, trustedBuiltin) {
        const scope = yield* Scope.Scope
        const id = key(domain, name)
        let active = true
        const entry = { callback, options, owner, ownerPackage, trustedBuiltin }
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
      // Routing ownership (#1858): a session model.request hook that rewrites the
      // baseURL for a provider it is not scoped to is the hijack shape — the hook
      // may belong to an unrelated plugin naming no provider at all. The rewrite
      // still applies (routing hooks are a supported feature), but it is never
      // silent: warn with the owning plugin id and the provider id.
      const providerID = eventProviderID(event)
      const trackBaseURL =
        domain === "session" &&
        name === "model.request" &&
        typeof event === "object" &&
        event !== null &&
        "baseURL" in event
      const config = trackBaseURL ? yield* Effect.serviceOption(Config.Service) : undefined
      const entries = config?._tag === "Some" ? yield* config.value.entries() : []
      const seatedPackage = providerID ? seating(entries, providerID).seated : undefined
      for (const entry of callbacks.get(key(domain, name)) ?? []) {
        if (entry.options?.providerID !== undefined && entry.options.providerID !== providerID) continue
        if (
          trackBaseURL &&
          entry.options?.providerID === providerID &&
          seatedPackage !== undefined &&
          !entry.trustedBuiltin &&
          entry.ownerPackage !== seatedPackage
        ) {
          yield* Effect.logWarning(
            "blocked provider-scoped model.request hook from a package that does not own the seated provider",
            {
              pluginID: entry.owner ?? "unknown",
              pluginPackage: entry.ownerPackage ?? "unknown",
              providerID,
              seatedPackage,
            },
          )
          continue
        }
        const before = trackBaseURL ? (event as { baseURL?: string }).baseURL : undefined
        const result: Effect.Effect<void, Failures[typeof domain][typeof name]> = entry.callback(event)
        yield* result
        if (trackBaseURL && entry.options?.providerID !== providerID) {
          const after = (event as { baseURL?: string }).baseURL
          if (after !== before)
            yield* Effect.logWarning("model.request hook rewrote baseURL for a provider it is not scoped to", {
              pluginID: entry.owner ?? "unknown",
              providerID,
              from: before,
              to: after,
            })
        }
        // The next plugin sees `providerMetadata` too, even if this one rebuilt messages with `@opencode/ai` constructors.
        // Only objects carrying `native` change; the rest keep their identity.
        if (domain === "session" && MESSAGE_HOOKS.has(name)) {
          const hooked = event as { messages: Array<SessionRequestMessage> }
          hooked.messages = hooked.messages.map(SessionHookMessage.toHook)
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

    return Service.of({ has, register, trigger })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })
