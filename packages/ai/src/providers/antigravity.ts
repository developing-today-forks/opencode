import type { ProviderPackage } from "../provider-package.js"
import { Provider } from "../provider.js"
import { Antigravity } from "../protocols/antigravity.js"
import { Auth } from "../route/auth.js"
import type { RequestOptions } from "../schema/index.js"
import { mergeNativeOptions, ProviderID, type ModelID } from "../schema/index.js"
import { AntigravityAuth } from "./antigravity-auth.js"

export const id = ProviderID.make("_antigravity")

export type ProviderOptionsInput = Antigravity.ProviderOptionsInput
export type OptionsInput = ProviderOptionsInput

export type Config = Omit<RequestOptions, "providerOptions"> & {
  readonly baseURL?: string
  /** Explicit auth override (tests, embedding hosts). Wins over the keyring. */
  readonly auth?: Auth.Definition
  /** Static access token (tests/offline). Wins over the keyring. */
  readonly accessToken?: string
  readonly providerOptions?: ProviderOptionsInput
}

export type Settings = ProviderPackage.Settings &
  ProviderOptionsInput & {
    readonly native?: ProviderOptionsInput
    readonly providerOptions?: ProviderOptionsInput
    readonly baseURL?: string
    readonly accessToken?: string
    // The deployed catalog's variants carry the OpenAI spelling; the
    // protocol accepts both, this key is forwarded as a provider option.
    readonly reasoning_effort?: string
  }

const configuredApi = (input: Config) => {
  const { baseURL, auth, accessToken, native, providerOptions, ...rest } = input
  return Antigravity.api.with<ProviderOptionsInput>({
    baseURL: baseURL ?? Antigravity.DEFAULT_BASE_URL,
    auth: AntigravityAuth.keyringAuth({ auth, accessToken }),
    metadataKey: id,
    options: { ...rest, native: mergeNativeOptions(providerOptions, native) },
  })
}

export const configure = (input: Config = {}) => {
  const built = Provider.make({ id, apis: { language: configuredApi(input) } })()
  return {
    id,
    model: (modelID: string | ModelID) => built.model(modelID),
    configure,
  }
}

export const provider = configure()
export const model: ProviderPackage.Definition<Settings, ProviderOptionsInput>["model"] = (
  modelID,
  { baseURL, accessToken, body, headers, native, providerOptions, ...settings },
) =>
  configure({
    baseURL,
    accessToken,
    http:
      headers === undefined && body === undefined
        ? undefined
        : { ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }) },
    // Package settings also carry connection keys (`apiKey`, `provider`) and the wire rejects unknown fields, so only
    // the options this protocol reads are forwarded.
    providerOptions: Object.fromEntries(
      Object.entries({ ...settings, ...providerOptions }).filter(([key]) => Antigravity.nativeKeys.includes(key)),
    ),
    native,
  }).model(modelID)

export * as Antigravity from "./antigravity.js"
