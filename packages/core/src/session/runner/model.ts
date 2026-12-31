export * as SessionRunnerModel from "./model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { Model as AIModel } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Context, Effect, Layer, Option, Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { ModelAlias } from "../../model-alias.js"
import { Identity } from "../../identity.js"
import { Integration } from "../../integration.js"
import { ModelResolver } from "../../model-resolver.js"
import { ModelRoute } from "../../model-route.js"
import { ConfigModelRoutesPlugin } from "../../config/plugin/model-routes.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { Provider } from "../../provider.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"

export class ModelNotSelectedError extends Schema.TaggedError<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  { sessionID: SessionSchema.ID },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID, detail: Schema.optional(Schema.String) },
) {
  override get message() {
    // A bare alias target carries an empty model id; name the original input, not a trailing slash.
    if (!this.modelID)
      return this.detail
        ? `Model unavailable: ${this.providerID}. ${this.detail}`
        : `Model unavailable: ${this.providerID}`
    if (this.providerID === "azure-cognitive-services")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use azure/${this.modelID} instead.`
    if (this.providerID === "google-vertex-anthropic")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use google-vertex/${this.modelID} instead.`
    // A configured provider-route diagnosis (#1720) names the route-specific cause.
    if (this.detail) return `Model unavailable: ${this.providerID}/${this.modelID}. ${this.detail}`
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}
export type Error = ModelNotSelectedError | ModelUnavailableError | ModelResolver.Error
export type Resolved = ModelResolver.Resolved

export const releaseProbe = (model: Resolved | undefined) => {
  const routing = model?.routing
  if (!routing?.probeClaim) return
  const claim = routing.probeClaim
  ModelRoute.releaseBenchProbe(routing.target, undefined, claim.claimedAt, claim.token)
  if (claim.credentialID) ModelRoute.releaseBenchProbe(routing.target, claim.credentialID, claim.claimedAt, claim.token)
}

export interface Interface {
  readonly select: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
  ) => Effect.Effect<
    { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
    ModelNotSelectedError | ModelUnavailableError | Integration.AuthorizationError
  >
  /** Availability is sampled lazily for each explicitly selected model resolution. */
  readonly resolve: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
    /** The live request's context size in tokens, when known: route targets whose per-target
     * ceiling it exceeds are skipped (over-limit). Unknown (undefined) never filters. */
    requestTokens?: number,
  ) => Effect.Effect<Resolved, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunnerModel") {}

/** Per pre-hook route (provider/model/baseURL), so state learned on one Session is shared by every Session on it. */
export const routeKey = (resolved: Resolved) =>
  `${resolved.ref.providerID}/${resolved.ref.id}/${typeof resolved.model.api.baseURL === "string" ? resolved.model.api.baseURL : ""}`

/** Builds a Resolved whose catalog identity mirrors the route model. Test or embedding seam. */
export const resolved = (
  model: AIModel,
  options: {
    readonly capabilities: Model.Capabilities
    readonly variant?: Model.VariantID
    readonly family?: Model.Info["family"]
    readonly credentialID?: Resolved["credentialID"]
    readonly cost: Model.Info["cost"]
    readonly limit: Model.Info["limit"]
    readonly compaction?: Provider.Compaction
    readonly transport?: Provider.Transport
    readonly routing?: Resolved["routing"]
  },
): Resolved => ({
  model,
  ref: Model.Ref.make({
    id: Model.ID.make(model.id),
    providerID: Provider.ID.make(model.provider),
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  }),
  ...(options.family === undefined ? {} : { family: options.family }),
  credentialID: options.credentialID,
  capabilities: options.capabilities,
  cost: options.cost,
  limit: options.limit,
  compaction: options.compaction,
  transport: options.transport,
  ...(options.routing === undefined ? {} : { routing: options.routing }),
})

/** Why a `<provider>/<model>` request found no catalog entry, when a configured provider route
 * explains it (#1720): the generic miss otherwise reads the same for a typo, a route that
 * validation dropped, and a route none of whose members offers the model. */
export const providerRouteDetail = (
  target: { readonly providerID: string; readonly id: string },
  declared: ReadonlySet<string>,
  catalog: ReadonlyArray<Pick<Model.Info, "providerID">>,
): string | undefined => {
  if (declared.size === 0) return undefined
  const present = catalog.some((model) => model.providerID === target.providerID)
  if (declared.has(target.providerID))
    return present
      ? `Provider route "${target.providerID}" has no eligible member offering "${target.id}".`
      : `Provider route "${target.providerID}" is configured but not active: it needs at least one member provider, and its id must not match a provider or a model route (experimental.routes.providers).`
  if (present) return undefined
  return `No provider or provider route is named "${target.providerID}". Configured provider routes: ${Array.from(declared).join(", ")}.`
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const config = yield* Effect.serviceOption(Config.Service)
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const providers = yield* Provider.Service
    const identities = yield* Identity.Service
    // A configured alias names the model it stands for; a real model keeps precedence over an alias of its name.
    const dealias = Effect.fn("SessionRunnerModel.dealias")(function* (
      ref: Model.Ref,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      if (Option.isNone(config)) return ref
      const aliases = Config.latest(yield* config.value.entries(), "aliases")
      if (!aliases) return ref
      const allModels = yield* available()
      const exists = ({ providerID, modelID }: { providerID: string; modelID: string }) =>
        allModels.some((m) => m.providerID === providerID && m.id === modelID)
      // A bare alias arrives as the provider field with an empty model id (PR #382's
      // CLI passthrough); build the reference from the alias name alone, keeping any
      // variant, instead of a trailing-slash string alias resolution rejects.
      try {
        const res = ModelAlias.resolveRef(aliases, ModelAlias.refString(ref), exists)
        return Model.Ref.make({
          providerID: Provider.ID.make(res.providerID),
          id: Model.ID.make(res.id),
          ...(res.variant ? { variant: Model.VariantID.make(res.variant) } : {}),
        })
      } catch (error) {
        // An alias cycle or depth overrun is a configuration error: name it in the
        // unavailable-model error instead of silently using the unresolved ref (#2567).
        if (error instanceof ModelAlias.AliasCycleError || error instanceof ModelAlias.AliasMaxDepthError)
          return yield* new ModelUnavailableError({
            providerID: ref.providerID,
            modelID: ref.id,
            detail: error.message,
          })
        return ref
      }
    })
    // Location plugins populate and filter the catalog asynchronously during layer startup.
    const select = Effect.fn("SessionRunnerModel.select")(function* (
      session: SessionSchema.Info,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const find = (ref: Model.Ref) =>
        available().pipe(
          Effect.map((models) => models.find((model) => model.providerID === ref.providerID && model.id === ref.id)),
        )
      if (session.model) {
        const target = yield* dealias(session.model, available)
        const info = yield* find(target)
        if (info) return { info, variant: target.variant }
        // A provider that uses an identity has no models while it is signed out, so it asks for the sign-in, as chat does.
        const named = (yield* providers.get(target.providerID))?.experimental?.identity
        if (named !== undefined)
          yield* identities.token(named).pipe(Effect.mapError((cause) => new Integration.AuthorizationError({ cause })))
        const declared = Option.isSome(config)
          ? ConfigModelRoutesPlugin.declaredProviderRouteIDs(yield* config.value.entries())
          : new Set<string>()
        const detail = providerRouteDetail(target, declared, yield* available())
        return yield* new ModelUnavailableError({
          providerID: target.providerID,
          modelID: target.id,
          ...(detail ? { detail } : {}),
        })
      }
      const agent = (yield* agents.select(session.agent)).info?.model
      const preferred = agent && (yield* find(agent))
      if (preferred) return { info: preferred, variant: agent.variant }
      // The server default follows the latest Session used anywhere, so a Session without a model stays on the model
      // its last step ran on instead of moving to a newer default mid-conversation.
      const ran = yield* store.lastModel(session.id)
      const previous = ran && (yield* find(ran))
      if (previous) return { info: previous, variant: ran.variant }
      const info = yield* resolver.fallback()
      if (info) return { info, variant: undefined }
      return yield* new ModelNotSelectedError({ sessionID: session.id })
    })
    return Service.of({
      select,
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, available, request, requestTokens) {
        const selected = yield* select(session, available)
        const ref = Model.Ref.make({
          providerID: selected.info.providerID,
          id: selected.info.id,
          ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        })
        const model = (yield* hooks.trigger("session", "experimental.model.resolve", {
          sessionID: session.id,
          agent: request.agent,
          kind: request.kind,
          model: ref,
        })).model
        // The session context travels with every resolution so routing judges root-session starts (#566, #2622)
        // and sizes route targets by the live request (#891).
        if (model.providerID === ref.providerID && model.id === ref.id && model.variant === ref.variant)
          return yield* resolver.resolveModel(
            selected.info,
            selected.variant,
            session.id,
            requestTokens,
            session.parentID,
          )
        // Same provider only: the model may be hidden from the picker, and its credentials and hooks stay the selection's.
        const resolved =
          model.providerID === ref.providerID
            ? yield* resolver.resolve(model, requestTokens, session.id, session.parentID)
            : undefined
        if (resolved) return resolved
        return yield* new ModelUnavailableError({ providerID: model.providerID, modelID: model.id })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [ModelResolver.node, Agent.node, PluginHooks.node, SessionStore.node, Provider.node, Identity.node],
})
