// Mistral Vibe provider (#1653) — a native wire-protocol emulation of the
// mistral-vibe CLI binary, in the fleet's direct-provider pattern (cf.
// antigravity): no vibe subprocess, no ACP host. The binary talks to the
// Mistral API with the official SDK — POST {api_base}/chat/completions,
// streamed, `Authorization: Bearer <key>` as the only auth header — and
// its preset api_base (https://api.mistral.ai/v1) is exactly this repo's
// MistralChat route, so the provider reuses that protocol unchanged and
// differs from the plain `mistral` provider only in branding, model
// presets/defaults, the attribution stamp below, and credential
// resolution: the key comes from the binary's own resolution
// (env -> ~/.vibe/.env -> OS keyring) via vibe-auth.ts, i.e. the
// credential the one-time `vibe --setup` browser sign-in provisions.
// The binary also stamps every request with a `metadata` attribution
// object (verified against a capture of the real mistral-vibe 3.1.0
// wire); the stamp is part of the emulation, not decoration. Billing,
// however, follows the KEY, not the stamp (verified empirically
// 2026-11-06): the keyring sign-in key bills the Vibe plan budget and
// any other key bills its own budget, stamp or no stamp. Plan billing
// therefore depends entirely on vibe-auth resolving the keyring key,
// which requires MISTRAL_API_KEY to be ABSENT from the process env:
// an env key wins the binary-faithful resolution and spends its own
// budget (that collision burned the account API pool on 2026-11-05
// and walled the mistral-plan route; root cause on #1653).
import { Effect } from "effect"
import type { ProviderPackage } from "../provider-package.js"
import { Provider } from "../provider.js"
import { MistralChat } from "../protocols/mistral-chat.js"
import { Auth } from "../route/auth.js"
import type { RequestOptions } from "../schema/index.js"
import { HttpTransport, type Transport, type TransportPrepareInput } from "../route/transport/index.js"
import { mergeJsonRecords, mergeNativeOptions, ProviderID, type ModelID } from "../schema/index.js"
import { VibeAuth, type CredentialSources } from "./vibe-auth.js"

export const id = ProviderID.make("_vibe")

export type ProviderOptionsInput = MistralChat.NativeOptionsInput
export type OptionsInput = ProviderOptionsInput

export type Config = Omit<RequestOptions, "providerOptions"> & {
  readonly baseURL?: string
  /** Explicit auth override (tests, embedding hosts). Wins over every credential tier. */
  readonly auth?: Auth.Definition
  /** Static API key (tests/offline). Wins over env, ~/.vibe/.env, and the keyring. */
  readonly apiKey?: string
  /** Injectable credential sources (tests). */
  readonly sources?: CredentialSources
  readonly providerOptions?: ProviderOptionsInput
}

export type Settings = ProviderPackage.Settings &
  ProviderOptionsInput & {
    readonly native?: ProviderOptionsInput
    readonly providerOptions?: ProviderOptionsInput
    readonly baseURL?: string
    readonly apiKey?: string
  }

/**
 * One of Vibe's own model presets (core/config in the mistral-vibe
 * package). Only the default model's limits, costs, and request defaults
 * were verified from the binary's source (its DEFAULT_ACTIVE_MODEL_CONFIG);
 * the remaining entries are the selectable preset ids from Vibe's catalog,
 * listed so deployments can declare them in config — no defaults are
 * invented for them.
 */
export interface ModelPreset {
  readonly id: string
  readonly name: string
  readonly alias?: string
  readonly context?: number
  readonly cost?: { readonly input: number; readonly output: number; readonly cacheRead?: number }
  readonly images?: boolean
  readonly defaults?: { readonly temperature?: number; readonly reasoningEffort?: string }
}

export const DEFAULT_MODEL_ID = "mistral-vibe-cli-latest"

export const MODELS: ReadonlyArray<ModelPreset> = [
  {
    id: "mistral-vibe-cli-latest",
    name: "Mistral Medium 3.5",
    alias: "mistral-medium-3.5",
    context: 262144,
    cost: { input: 1.5, output: 7.5, cacheRead: 0.15 },
    images: true,
    // The binary's active-model config: temperature 1.0 (top_p is then
    // suppressed — Mistral rejects both) and thinking "high".
    defaults: { temperature: 1.0, reasoningEffort: "high" },
  },
  { id: "mistral-medium-latest", name: "Mistral Medium" },
  { id: "mistral-large-latest", name: "Mistral Large" },
  { id: "mistral-small-latest", name: "Mistral Small" },
  { id: "codestral-latest", name: "Codestral" },
  { id: "ministral-14b-latest", name: "Ministral 14B" },
  { id: "ministral-8b-latest", name: "Ministral 8B" },
  { id: "ministral-3b-latest", name: "Ministral 3B" },
]

export const route = MistralChat.api.with<ProviderOptionsInput>({
  baseURL: MistralChat.DEFAULT_BASE_URL,
  metadataKey: id,
})
export const routes = [route]

/**
 * The constant part of the binary's per-request attribution stamp
 * (`metadata: {call_source: "vibe_code", host_kind: "local",
 * call_type: "main_call", session_id}`). `call_source` is the metering
 * key for the Vibe quota marts. `session_id` is per-session state, not
 * a route constant, so it is deliberately absent here — a caller that
 * supplies one passes it through the same body merge.
 */
export const ATTRIBUTION_METADATA = {
  call_source: "vibe_code",
  host_kind: "local",
  call_type: "main_call",
} as const

const presetFor = (modelID: string) => MODELS.find((preset) => preset.id === modelID || preset.alias === modelID)

/** The preset's request defaults sit UNDER the caller's explicit config. */
const withPresetDefaults = (input: Config, modelID: string): Config => {
  const defaults = presetFor(modelID)?.defaults
  if (!defaults) return input
  return {
    ...input,
    // Mistral rejects temperature and top_p together, so caller topP
    // suppresses this preset-only temperature default.
    ...(defaults.temperature === undefined || input.topP !== undefined || input.temperature !== undefined
      ? {}
      : { temperature: defaults.temperature }),
    providerOptions: {
      ...(defaults.reasoningEffort === undefined ? {} : { reasoningEffort: defaults.reasoningEffort }),
      ...input.providerOptions,
    },
  }
}

// =============================================================================
// Transport: Mistral Chat SSE with Vibe's single auth retry (#1900).
// Shape chosen for #1900 (the muse-direct/antigravity transport shape):
// on a 401 the cached credential is invalidated, the request is
// re-prepared so auth re-resolves the credential from its sources, and
// the request is retried exactly once. This is VibeAuth.invalidate()'s
// production caller: without it the process-global cache in vibe-auth
// served a rotated or revoked key forever, so every request 401'd until
// the host process restarted. The wrapper lives on the Vibe route only;
// the plain mistral provider keeps the unwrapped MistralChat transport.
// Explicit-source calls bypass the process cache (vibe-auth), so for
// them invalidation is a no-op and re-preparation re-reads the sources.
// =============================================================================
const sse = MistralChat.httpTransport

const isUnauthorized = (error: { readonly reason: { readonly _tag: string } }) =>
  error.reason._tag === "Authentication" && (error.reason as { http?: { status?: number } }).http?.status === 401

// The MistralChat route's Prepared type is the SSE transport's own, so
// the prepare input (needed to re-prepare on a 401) cannot ride inside
// the prepared value the way the muse-direct/antigravity transports
// carry it; it is keyed by the prepared instance instead.
const prepareInputs = new WeakMap<HttpTransport.HttpPrepared<string>, TransportPrepareInput<MistralChat.MistralBody>>()

export const transport: Transport<MistralChat.MistralBody, HttpTransport.HttpPrepared<string>, string> = {
  id: sse.id,
  prepare: (input) =>
    sse.prepare(input).pipe(
      Effect.tap((http) =>
        Effect.sync(() => {
          prepareInputs.set(http, input)
        }),
      ),
    ),
  execute: (prepared, request, runtime, options) =>
    Effect.gen(function* () {
      const first = yield* Effect.result(sse.execute(prepared, request, runtime, options))
      if (first._tag === "Success") return first.success
      if (!isUnauthorized(first.failure)) return yield* first.failure
      const input = prepareInputs.get(prepared)
      if (!input) return yield* first.failure
      VibeAuth.invalidate()
      const retried = yield* sse
        .prepare(input)
        .pipe(Effect.flatMap((http) => sse.execute(http, request, runtime, options)))
      return retried
    }),
}

const vibeApi = { ...MistralChat.api, transport }

const configuredApi = (input: Config) => {
  const { baseURL, auth, apiKey, sources, http, native, providerOptions, ...rest } = input
  return vibeApi.with<ProviderOptionsInput>({
    baseURL: baseURL ?? MistralChat.DEFAULT_BASE_URL,
    auth: VibeAuth.vibeAuth({ auth, apiKey, sources }),
    metadataKey: id,
    // The attribution stamp rides as a route-default http.body overlay,
    // UNDER caller config: route defaults merge under model/request
    // http options, and the transport overlays the merged http.body
    // onto the protocol body (bodyWithOverlay) — so the wire body
    // always carries the stamp, and caller-supplied metadata wins per
    // key. The pre-merge here keeps that true even when the caller
    // configured http on the provider itself.
    options: {
      ...rest,
      native: mergeNativeOptions(providerOptions, native),
      http: { ...http, body: mergeJsonRecords({ metadata: ATTRIBUTION_METADATA }, http?.body) },
    },
  })
}

export const configure = (input: Config = {}) => {
  return {
    id,
    // Preset defaults differ by model, so each model gets its own API.
    model: (modelID: string | ModelID) =>
      Provider.make({ id, apis: { language: configuredApi(withPresetDefaults(input, String(modelID))) } })().model(
        modelID,
      ),
    configure,
  }
}

export const provider = configure()

export const model: ProviderPackage.Definition<Settings, ProviderOptionsInput>["model"] = (
  modelID,
  // Core's settings also carry `authToken` and `provider`: connection keys, never request options.
  { baseURL, apiKey, body, headers, authToken, provider: _, native, providerOptions, ...settings },
) =>
  configure({
    baseURL,
    apiKey,
    http:
      headers === undefined && body === undefined
        ? undefined
        : { ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }) },
    providerOptions: { ...settings, ...providerOptions },
    native,
  }).model(modelID)

export * as Vibe from "./vibe.js"
