// Muse direct — the Muse plan's contributor seats served over
// Meta's native wire (#1825). This provider replaces the loopback
// bin/muse-proxy.mjs door: same provider id (`muse-direct`), same
// model ids, but the request now goes straight from this process to
// https://api.meta.ai/v1/responses, authenticated with the plan's
// minted inference key (see providers/muse-direct-auth.ts for the
// in-process exchange) and with the plan attestation's tool-name
// aliasing applied in the protocol (see
// protocols/muse-direct-responses.ts). No subprocess, no Muse CLI,
// no proxy hop.
//
// Id discipline: this is NOT the `meta` provider. `meta` is the one
// sanctioned door to the Meta pool for the pay-as-you-go API key;
// `muse-direct` is the plan-backed door for the contributor seats
// the fleet's routes pin deliberately. The two share Meta's Responses
// wire implementation and nothing else — different credentials,
// different routes, different provider ids.
import type { ProviderPackage } from "../provider-package.js"
import { Provider } from "../provider.js"
import { MuseDirectResponses } from "../protocols/muse-direct-responses.js"
import { MuseDirectAuth, type CredentialSources } from "./muse-direct-auth.js"
import { Api } from "../api.js"
import type { RequestOptions } from "../schema/index.js"
import { Auth } from "../route/auth.js"
import { mergeNativeOptions, ProviderID, type ModelID } from "../schema/index.js"
import type { OpenResponsesNativeOptionsInput } from "./open-responses-options.js"

export const id = ProviderID.make("_muse")
const baseURL = "https://api.meta.ai/v1"

export type ProviderOptionsInput = OpenResponsesNativeOptionsInput

export type LanguageModelOptions = Omit<RequestOptions, "providerOptions"> & {
  readonly baseURL?: string
  /** An already-minted inference key, used directly (tests/offline). The live path exchanges the Muse account credential instead. */
  readonly apiKey?: string
  readonly auth?: Auth.Definition
  readonly sources?: CredentialSources
  readonly providerOptions?: ProviderOptionsInput
}

export type Settings = ProviderPackage.Settings &
  ProviderOptionsInput & {
    readonly native?: ProviderOptionsInput
    readonly providerOptions?: ProviderOptionsInput
    readonly apiKey?: string
    readonly baseURL?: string
    /**
     * Effort in the v1 config dialect (the shape the fleet's config
     * files write): named `reasoning_effort`, and — for model/variant
     * overlays — nested under an `options` key by the v1 migration.
     * Normalized to the native `reasoningEffort` option in
     * fromSettings; the antigravity provider holds the same top-level
     * key for the same reason.
     */
    readonly reasoning_effort?: string
    readonly options?: {
      readonly reasoningEffort?: string
      readonly reasoning_effort?: string
    }
  }

/**
 * The contributor models the fleet's Muse plan seats pin. No limits
 * or costs are invented for them; deployments declare those in
 * config.
 */
export interface ModelPreset {
  readonly id: string
  readonly name: string
}

export const DEFAULT_MODEL_ID = "muse-spark-1.3-contributor"

export const MODELS: ReadonlyArray<ModelPreset> = [
  { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 Contributor" },
  { id: "muse-wonder-1.0-contributor", name: "Muse Wonder 1.0 Contributor" },
]

const responsesApi = Api.http({
  name: "muse-direct-responses",
  kind: "language",
  protocol: MuseDirectResponses.protocol,
  path: "/responses",
  // Meta Responses does not support WebSocket upgrades; always use HTTP/SSE.
  transport: MuseDirectResponses.transport,
}).with<ProviderOptionsInput>({
  baseURL,
  metadataKey: "_muse",
  options: { native: { store: false, include: ["reasoning.encrypted_content"] } },
})

export const routes = [responsesApi]
export const route = responsesApi

export const configure = (input: LanguageModelOptions = {}) => {
  const { apiKey, auth, sources, baseURL: endpoint, native, providerOptions, ...defaults } = input
  const configuredResponses = responsesApi.with<ProviderOptionsInput>({
    baseURL: endpoint ?? baseURL,
    auth: MuseDirectAuth.museDirectAuth({ auth, apiKey, sources }),
    options: { ...defaults, native: mergeNativeOptions(providerOptions, native) },
  })
  const built = Provider.make({ id, apis: { language: configuredResponses } })()
  const responses = (modelID: string | ModelID) => built.model(modelID)
  return { id, model: responses, responses, configure }
}

export const provider = configure()
export const responses = provider.responses

export const model: ProviderPackage.Definition<Settings, ProviderOptionsInput>["model"] = (modelID, settings) =>
  fromSettings(settings).responses(modelID)

function fromSettings({
  apiKey,
  baseURL,
  body,
  headers,
  reasoning_effort,
  options,
  native,
  providerOptions: earlier,
  // Core's settings also carry these connection keys; they are never request options.
  provider: _,
  authToken,
  ...settings
}: Settings) {
  const providerOptions = { ...settings, ...earlier }
  const effort =
    providerOptions.reasoningEffort ?? reasoning_effort ?? options?.reasoningEffort ?? options?.reasoning_effort
  return configure({
    apiKey,
    baseURL,
    http:
      headers === undefined && body === undefined
        ? undefined
        : { ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }) },
    providerOptions: { ...providerOptions, ...(effort !== undefined ? { reasoningEffort: effort } : {}) },
    native,
  })
}

export * as MuseDirect from "./muse-direct.js"
