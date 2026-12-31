import { describe, expect } from "bun:test"
import { AI, ai, type Model as AIModel, Message } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { compileRequest } from "../../ai/test/lib/testing"
import { ConfigProvider, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { AISDKNative } from "@opencode/core/aisdk-native"
import { Credential } from "@opencode/core/credential"
import { Identity } from "@opencode/core/identity"
import { Integration } from "@opencode/core/integration"
import { Database } from "@opencode/core/database/database"
import { Compatibility, ID, Info, Model, VariantID } from "@opencode/core/model"
import { ModelPlan } from "@opencode/core/model-plan"
import { Provider } from "@opencode/core/provider"
import { Variant } from "@opencode/core/variant"
import fs from "node:fs/promises"
import fsSync from "node:fs"
import os from "node:os"
import path from "node:path"
import { ModelResolver, UnsupportedTierError } from "@opencode/core/model-resolver"
import { ModelRoute } from "@opencode/core/model-route"
import type { QuotaSnapshot } from "@opencode/core/quota-snapshot"
import { ModelRouteLog } from "@opencode/core/model-route-log"
import { ModelRouteOverrides } from "@opencode/core/model-route-overrides"
import { RouteAttemptTable } from "@opencode/core/model-route-log/sql"
import { ModelRouteAutonomy } from "@opencode/core/model-route-autonomy"
import { AISDK } from "@opencode/core/aisdk"
import { Npm } from "@opencode/util/npm"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { it, testEffect } from "./lib/effect"
import { withTempDir } from "./fixture/tmpdir"
import { withEnv } from "./fixture/env"
import { noIdentities } from "./fixture/identity"
import { languageModel } from "../../ai/test/lib/model"

const itWithRouteLog = testEffect(LayerNode.compile(LayerNode.group([ModelRouteLog.node, Database.node])))

// The request a model sends, captured before it leaves; fails when the request fails before it is sent.
const sent = Effect.fnUntraced(function* (model: AIModel) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = []
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => requests.push(request)).pipe(Effect.andThen(Effect.die("captured"))),
    ),
  )
  const exit = yield* ai
    .generate({ model, prompt: "Hello" })
    .pipe(Effect.provide(AI.layer.pipe(Layer.provide(http))), Effect.exit)
  const request = requests[0]
  if (request !== undefined) return request
  return yield* Exit.isFailure(exit) ? Effect.failCause(exit.cause) : Effect.die("no request was sent")
})

// The api-version an Azure model sends.
const azureQuery = (model: AIModel) =>
  withConfigEnv({ AZURE_OPENAI_API_KEY: "fixture" }, () => sent(model)).pipe(
    Effect.map((request) => new URL(request.url).searchParams.get("api-version")),
  )

interface RequestOptions {
  readonly providerID?: Provider.ID
  readonly canonical?: Provider.ID
  readonly modelID?: string
  readonly family?: string
  readonly compatibility?: Compatibility
  readonly settings?: Info["settings"]
  readonly headers?: Info["headers"]
  readonly body?: Info["body"]
  readonly variants?: Info["variants"]
  readonly limit?: Info["limit"]
  readonly freeform?: Info["capabilities"]["freeform"]
  readonly temperature?: boolean
}

function model(packageName: string | undefined, options: RequestOptions = {}) {
  const { supportsToolUpdates, ...compatibility } = options.compatibility ?? {}
  const info: Model.MutableInfo = {
    id: ID.make("test-model"),
    modelID: ID.make(options.modelID ?? "api-test-model"),
    providerID: options.providerID ?? Provider.ID.make("test-provider"),
    canonical: options.canonical,
    family: options.family === undefined ? undefined : Model.Family.make(options.family),
    name: "Test model",
    compatibility: options.compatibility
      ? {
          ...compatibility,
          ...(supportsToolUpdates === undefined ? {} : { supportsToolUpdates: [...supportsToolUpdates] }),
        }
      : undefined,
    package: packageName,
    settings: options.settings ?? {},
    headers: options.headers ?? { "x-test": "header" },
    body: options.body ?? { custom_extension: { enabled: true } },
    capabilities: {
      tools: true,
      input: ["text"],
      output: ["text"],
      freeform: options.freeform?.slice(),
      temperature: options.temperature,
    },
    variants: structuredClone(options.variants ?? []) as Model.MutableInfo["variants"],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: options.limit ?? { context: 100, output: 20 },
  }
  AISDKNative.rewrite(info, {
    builtins: Provider.builtinPackages,
    specifier: packageName,
    providerID: info.providerID,
    canonical: info.canonical,
    modelID: info.modelID,
  })
  return Info.make(info)
}

function withConfigEnv<A, E, R>(env: Record<string, string>, effect: () => Effect.Effect<A, E, R>) {
  return effect().pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))
}

describe("ModelResolver", () => {
  it.effect("gives the AI model the catalog's freeform formats, and none when the catalog lists none", () =>
    Effect.gen(function* () {
      const formats = (freeform?: Info["capabilities"]["freeform"]) =>
        ModelResolver.fromCatalogModel(model(Provider.aisdk("@ai-sdk/openai"), { freeform })).pipe(
          Effect.map((resolved) => resolved.capabilities?.tools?.freeform),
        )
      expect(yield* formats(["text", "lark"])).toEqual(["text", "lark"])
      expect(yield* formats()).toEqual([])
    }),
  )

  it.effect("gives the AI model the catalog's temperature support", () =>
    Effect.gen(function* () {
      const temperature = (supported?: boolean) =>
        ModelResolver.fromCatalogModel(model(Provider.aisdk("@ai-sdk/openai"), { temperature: supported })).pipe(
          Effect.map((resolved) => resolved.capabilities?.temperature),
        )
      expect(yield* temperature(false)).toBe(false)
      expect(yield* temperature()).toBeUndefined()
    }),
  )

  it.effect("gives the AI model the effort and system update flags, and leaves them unset otherwise", () =>
    Effect.gen(function* () {
      const flags = (compatibility?: Compatibility) =>
        ModelResolver.fromCatalogModel(model("@opencode/ai/providers/anthropic", { compatibility })).pipe(
          Effect.map((resolved) => ({
            effort: resolved.capabilities?.reasoning?.updates,
            system: resolved.capabilities?.systemUpdates,
          })),
        )
      expect(yield* flags({ supportsEffortUpdates: true, supportsSystemUpdates: true })).toEqual({
        effort: true,
        system: true,
      })
      expect(yield* flags({ supportsSystemUpdates: false })).toEqual({ effort: undefined, system: false })
      expect(yield* flags()).toEqual({ effort: undefined, system: undefined })
    }),
  )

  it.effect("constructs native Azure requests with deployment IDs and projected resource URLs", () =>
    Effect.gen(function* () {
      const responses = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/azure"), {
          providerID: Provider.ID.azure,
          modelID: "responses-deployment",
          settings: { resourceName: "modern-resource", apiVersion: "2025-01-01-preview" },
        }),
        Credential.Key.make({ type: "key", key: "secret" }),
      )
      const chat = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/azure"), {
          providerID: Provider.ID.azure,
          modelID: "chat-deployment",
          settings: { resourceName: "modern-resource", useCompletionUrls: true },
        }),
      )
      const deployment = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/azure"), {
          providerID: Provider.ID.azure,
          modelID: "legacy-url-deployment",
          settings: {
            resourceName: "modern-resource",
            apiVersion: "2025-01-01-preview",
            useDeploymentBasedUrls: true,
          },
        }),
      )
      const compatible = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai-compatible"), {
          providerID: Provider.ID.azure,
          modelID: "legacy-deployment",
          settings: {
            resourceName: "legacy-resource",
            baseURL: "https://legacy-resource.cognitiveservices.azure.com/openai",
          },
        }),
      )

      expect(responses).toMatchObject({ id: "responses-deployment", provider: "azure" })
      expect(responses.api).toMatchObject({
        name: "responses",
        baseURL: "https://modern-resource.openai.azure.com/openai/v1",
      })
      expect(yield* azureQuery(responses)).toBe("2025-01-01-preview")
      expect(chat).toMatchObject({ id: "chat-deployment", provider: "azure" })
      expect(chat.api.name).toBe("chat-completions")
      expect(deployment).toMatchObject({ id: "legacy-url-deployment", provider: "azure" })
      expect(deployment.api.baseURL).toBe(
        "https://modern-resource.openai.azure.com/openai/deployments/legacy-url-deployment",
      )
      expect(yield* azureQuery(deployment)).toBe("2025-01-01-preview")
      expect(compatible).toMatchObject({ id: "legacy-deployment", provider: "azure" })
      expect(compatible.api.baseURL).toBe("https://legacy-resource.cognitiveservices.azure.com/openai")
    }),
  )

  it.effect("routes compatible packages to the host's dedicated package when one exists", () =>
    Effect.gen(function* () {
      // The package each host resolves to, by the protocol and `native` metadata namespace its model uses.
      const routes = {
        "alibaba-coding-plan-cn": ["alibaba-chat", "alibaba"],
        baseten: ["openai-chat", "baseten"],
        deepseek: ["openai-chat", "deepseek"],
        "fireworks-ai": ["openai-chat", "fireworks"],
        "moonshotai-cn": ["moonshot-chat", "moonshot"],
        zhipuai: ["zai-chat", "zai"],
        "zhipuai-coding-plan": ["zai-chat", "zai"],
        cerebras: ["openai-chat", "cerebras"],
        deepinfra: ["openai-chat", "deepinfra"],
        groq: ["openai-chat", "groq"],
        togetherai: ["openai-chat", "togetherai"],
      }
      for (const [providerID, [protocol, metadataKey]] of Object.entries(routes)) {
        const selected = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/openai-compatible"), {
            providerID: Provider.ID.make(providerID),
            settings: { baseURL: "https://provider.example/v1/openai", apiKey: "fixture" },
          }),
        )
        expect(String(selected.provider)).toBe(providerID)
        expect(selected.api.metadataKey).toBe(metadataKey)
        expect(selected.api.baseURL).toBe("https://provider.example/v1/openai")
        const prepared = yield* compileRequest(ai.request({ model: selected, prompt: "Hello" }))
        expect(prepared.protocol).toBe(protocol)
        expect(prepared.body.messages).toEqual([{ role: "user", content: "Hello" }])
        expect(prepared.body).not.toHaveProperty("apiKey")
      }
    }),
  )

  it.effect("resolves environment templates before native providers inspect endpoints", () =>
    withEnv({ AZURE_HOST: "resource.openai.azure.com" }, () =>
      Effect.gen(function* () {
        const resolved = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/azure"), {
            providerID: Provider.ID.azure,
            settings: { baseURL: "https://${AZURE_HOST}/openai" },
          }),
        )

        expect(resolved.api.baseURL).toBe("https://resource.openai.azure.com/openai/v1")
        expect(yield* azureQuery(resolved)).toBe("v1")
      }),
    ),
  )

  it.effect("maps Bedrock Mantle GPT-OSS models to Chat and other models to Responses", () =>
    Effect.gen(function* () {
      const credential = Credential.Key.make({ type: "key", key: "secret" })
      const responses = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/amazon-bedrock/mantle"), {
          modelID: "openai.gpt-5.5",
          settings: { region: "us-east-2" },
        }),
        credential,
      )
      const chat = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/amazon-bedrock/mantle"), {
          modelID: "openai.gpt-oss-20b",
          settings: { region: "us-east-2" },
        }),
        credential,
      )

      expect(responses.api).toMatchObject({
        name: "responses",
        baseURL: "https://bedrock-mantle.us-east-2.api.aws/v1",
      })
      expect(chat.api).toMatchObject({
        name: "chat-completions",
        baseURL: "https://bedrock-mantle.us-east-2.api.aws/v1",
      })
    }),
  )

  it.effect("resolves Bedrock Mantle catalog endpoints from the configured region", () =>
    withEnv({ AWS_REGION: undefined }, () =>
      Effect.gen(function* () {
        const catalog = model(Provider.aisdk("@ai-sdk/amazon-bedrock/mantle"), {
          providerID: Provider.ID.amazonBedrock,
          modelID: "openai.gpt-5.5",
          settings: {
            region: "us-west-2",
            baseURL: "https://bedrock-mantle.${AWS_REGION}.api.aws/openai/v1",
          },
        })
        const resolved = yield* ModelResolver.fromCatalogModel(catalog)

        expect(resolved.api).toMatchObject({
          name: "responses",
          baseURL: "https://bedrock-mantle.us-west-2.api.aws/openai/v1",
        })
        expect(catalog.settings?.baseURL).toBe("https://bedrock-mantle.us-west-2.api.aws/openai/v1")
      }),
    ),
  )

  it.effect("fills Mantle catalog URLs from the provider region", () =>
    withEnv({ AWS_REGION: undefined, AWS_DEFAULT_REGION: undefined }, () =>
      Effect.gen(function* () {
        const catalog = model(Provider.aisdk("@ai-sdk/amazon-bedrock/mantle"), {
          providerID: Provider.ID.amazonBedrock,
          modelID: "openai.gpt-5.5",
          settings: { baseURL: "https://bedrock-mantle.${AWS_REGION}.api.aws/openai/v1" },
        })
        const resolved = yield* ModelResolver.fromCatalogModel({
          ...catalog,
          settings: Provider.mergeOverlay({ region: "us-west-2" }, catalog.settings),
        })

        expect(resolved.api.baseURL).toBe("https://bedrock-mantle.us-west-2.api.aws/openai/v1")
      }),
    ),
  )

  it.effect("prefers the configured Mantle region over the environment", () =>
    withEnv({ AWS_REGION: "us-east-1" }, () =>
      Effect.gen(function* () {
        const resolved = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/amazon-bedrock/mantle"), {
            modelID: "openai.gpt-5.5",
            settings: {
              region: "us-west-2",
              baseURL: "https://bedrock-mantle.${AWS_REGION}.api.aws/openai/v1",
            },
          }),
        )

        expect(resolved.api.baseURL).toBe("https://bedrock-mantle.us-west-2.api.aws/openai/v1")
      }),
    ),
  )

  it.effect("signs AI SDK Bedrock credentials that name no region in the environment's region", () =>
    // The URL reads the region when the model is made, and signing reads it when the request is sent.
    withEnv({ AWS_REGION: "eu-west-1" }, () =>
      withConfigEnv({ AWS_REGION: "eu-west-1" }, () =>
        Effect.gen(function* () {
          const signed = Effect.fnUntraced(function* (packageName: string, modelID: string) {
            const resolved = yield* ModelResolver.fromCatalogModel(
              model(Provider.aisdk(packageName), {
                modelID,
                settings: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" },
              }),
            )
            const headers = (yield* sent(resolved)).headers
            return { baseURL: resolved.api.baseURL, authorization: headers.authorization }
          })

          const converse = yield* signed("@ai-sdk/amazon-bedrock", "anthropic.claude-sonnet-4-6")
          const mantle = yield* signed("@ai-sdk/amazon-bedrock/mantle", "openai.gpt-oss-120b")

          expect(converse.baseURL).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com")
          expect(converse.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d+\/eu-west-1\/bedrock\//)
          expect(mantle.baseURL).toBe("https://bedrock-mantle.eu-west-1.api.aws/v1")
          expect(mantle.authorization).toMatch(
            /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d+\/eu-west-1\/bedrock-mantle\//,
          )
        }),
      ),
    ),
  )

  it.effect("uses the API modelID instead of the catalog ID for native OpenAI routes", () =>
    Effect.gen(function* () {
      const catalog = model(Provider.aisdk("@ai-sdk/openai"), {
        settings: { baseURL: "https://openai.example/v1" },
        limit: { context: 100, input: 80, output: 20 },
      })
      const resolved = yield* ModelResolver.fromCatalogModel(
        catalog,
        Credential.Key.make({ type: "key", key: "secret" }),
      )

      expect(catalog.id).toBe(ID.make("test-model"))
      expect(resolved).toMatchObject({ id: "api-test-model", provider: "test-provider" })
      expect(resolved.api).toMatchObject({
        name: "responses",
        metadataKey: "openai",
        baseURL: "https://openai.example/v1",
      })
      expect(resolved.options).toMatchObject({
        http: { headers: { "x-test": "header" }, body: { custom_extension: { enabled: true } } },
      })
      const prepared = yield* compileRequest(ai.request({ model: resolved, prompt: "Hello" }))
      expect(prepared.body.max_output_tokens).toBeUndefined()
      expect(JSON.stringify(prepared.body)).not.toContain("max_output_tokens")
    }),
  )

  it.effect("keeps catalog apiKey credentials out of provider JSON", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { apiKey: "secret", baseURL: "https://openai.example/v1" },
        }),
      )
      const prepared = yield* compileRequest(ai.request({ model: resolved, prompt: "Hello" }))

      expect(JSON.stringify(prepared.body)).not.toContain("apiKey")
      expect(JSON.stringify(prepared.body)).not.toContain("secret")
    }),
  )

  it.effect("treats an empty configured API key as omitted", () =>
    withConfigEnv({ OPENAI_API_KEY: "environment-key" }, () =>
      Effect.gen(function* () {
        const resolved = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/openai"), {
            settings: { apiKey: "", baseURL: "https://openai.example/v1" },
          }),
        )
        const headers = (yield* sent(resolved)).headers

        expect(headers.authorization).toBe("Bearer environment-key")
      }),
    ),
  )

  it.effect("uses no native API-key auth for explicitly enabled providers without credentials", () => {
    const selected = model(Provider.aisdk("@ai-sdk/google"), {
      providerID: Provider.ID.make("gateway"),
      canonical: Provider.ID.google,
      settings: { baseURL: "https://gateway.example.com/v1" },
      headers: { "cf-access-token": "access-token" },
    })
    const selections = [
      selected,
      model(Provider.aisdk("@ai-sdk/mistral"), {
        providerID: Provider.ID.make("gateway"),
        settings: { baseURL: "https://mistral.example.com/v1" },
        headers: { "cf-access-token": "access-token" },
      }),
      model("@opencode/ai/providers/mistral", {
        providerID: Provider.ID.make("gateway"),
        settings: { baseURL: "https://native-mistral.example.com/v1" },
        headers: { "cf-access-token": "access-token" },
      }),
      ...["baseten", "cloudflare-ai-gateway", "cloudflare-workers-ai", "deepseek", "fireworks"].map((name) =>
        model(`@opencode/ai/providers/${name}`, {
          providerID: Provider.ID.make("gateway"),
          settings: { baseURL: `https://${name}.example.com/v1` },
          headers: { "cf-access-token": "access-token" },
        }),
      ),
    ]
    const provider = Provider.Info.make({
      ...Provider.Info.empty(selected.providerID),
      activation: "enabled",
      package: selected.package ?? "",
      settings: selected.settings,
      headers: selected.headers,
    })
    const providers = Layer.mock(Provider.Service, {
      get: () => Effect.succeed(provider),
    })
    const models = Layer.mock(Model.Service, {
      get: () => Effect.succeed(selected),
    })
    const integrations = Layer.mock(Integration.Service, {
      revision: () => 0,
      connection: {
        active: (id) => {
          expect(id).toBe(Integration.ID.make("gateway"))
          return Effect.undefined
        },
        resolve: () => Effect.die("unused"),
        key: () => Effect.die("unused"),
        external: () => Effect.die("unused"),
        activate: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
        status: () => Effect.die("unused"),
      },
      oauth: {
        connect: () => Effect.die("unused"),
        status: () => Effect.die("unused"),
        complete: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
      },
      command: {
        connect: () => Effect.die("unused"),
        status: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
      },
    })
    const npm = Layer.mock(Npm.Service, {
      add: () => Effect.die("unused"),
      which: () => Effect.die("unused"),
    })
    const aisdk = Layer.mock(AISDK.Service, {
      hook: {
        sdk: () => Effect.die("unused"),
        language: () => Effect.die("unused"),
      },
      model: () => Effect.die("unused"),
    })
    const layer = ModelResolver.layer.pipe(
      Layer.provide(Layer.mergeAll(providers, models, integrations, noIdentities, npm, aisdk)),
    )

    return withConfigEnv({}, () =>
      Effect.gen(function* () {
        const resolver = yield* ModelResolver.Service
        yield* Effect.forEach(selections, (selection) =>
          Effect.gen(function* () {
            const resolved = yield* resolver.resolveModel(selection)
            const headers = (yield* sent(resolved.model)).headers

            expect(resolved.limit).toEqual(selection.limit)
            expect(resolved.ref.providerID).toBe(selection.providerID)
            expect(String(resolved.model.provider)).toBe(selection.canonical ?? selection.providerID)
            expect(headers["cf-access-token"]).toBe("access-token")
            expect(headers.authorization).toBeUndefined()
            expect(headers["x-goog-api-key"]).toBeUndefined()
          }),
        )
      }).pipe(Effect.provide(layer)),
    )
  })

  describe("identities", () => {
    const unused = () => Effect.die("unused")
    const acmeProvider = (fields: Partial<Provider.Info> = {}) =>
      Provider.Info.make({
        ...Provider.Info.empty(Provider.ID.make("acme-ai")),
        activation: "enabled",
        experimental: { identity: "acme" },
        ...fields,
      })
    const integrations = (active: Integration.Interface["connection"]["active"] = unused) =>
      Layer.mock(Integration.Service, {
        revision: () => 0,
        connection: {
          active,
          resolve: unused,
          key: unused,
          external: unused,
          activate: unused,
          remove: unused,
          status: unused,
        },
        oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
        command: { connect: unused, status: unused, cancel: unused },
      })
    const identities = (token: Identity.Interface["token"]) =>
      Layer.mock(Identity.Service, {
        token,
        headers: (headers) =>
          Effect.succeed(
            headers &&
              Object.fromEntries(
                Object.entries(headers).map(([key, value]) => [key, value.replace("{identity:acme}", "header-token")]),
              ),
          ),
      })
    const resolverLayer = (input: {
      readonly provider: Provider.Info
      readonly identities: Layer.Layer<Identity.Service>
      readonly integrations?: Layer.Layer<Integration.Service>
      readonly aisdk?: Layer.Layer<AISDK.Service>
    }) =>
      ModelResolver.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(Provider.Service, { get: () => Effect.succeed(input.provider) }),
            Layer.mock(Model.Service, {}),
            // A provider with an identity never reads a connection of its own.
            input.integrations ?? integrations(),
            input.identities,
            Layer.mock(Npm.Service, { add: unused, which: unused }),
            input.aisdk ?? Layer.mock(AISDK.Service, { hook: { sdk: unused, language: unused }, model: unused }),
          ),
        ),
      )
    const packages = [
      "@opencode/ai/providers/openai-compatible",
      "@opencode/ai/providers/anthropic",
      "@opencode/ai/providers/google",
    ]
    const native = packages.map((name) =>
      model(name, {
        providerID: Provider.ID.make("acme-ai"),
        settings: { apiKey: "configured-key", baseURL: `https://gateway.example.com/${name.split("/").at(-1)}` },
        headers: { authorization: "Bearer stale", "x-gateway-key": "header" },
      }),
    )

    it.effect("sends a provider's identity token as its bearer token, in place of any configured key", () => {
      const tokens = ["token-1", "token-2", "token-3", "token-4", "token-5", "token-6"]
      return withConfigEnv({}, () =>
        Effect.gen(function* () {
          const resolver = yield* ModelResolver.Service
          // Each resolve asks the identity again, so a renewed token is used.
          const sentHeaders = yield* Effect.forEach([...native, ...native], (selection) =>
            resolver.resolveModel(selection).pipe(Effect.flatMap((resolved) => sent(resolved.model))),
          ).pipe(Effect.map((requests) => requests.map((request) => request.headers)))
          expect(sentHeaders.map((headers) => headers.authorization)).toEqual(
            ["token-1", "token-2", "token-3", "token-4", "token-5", "token-6"].map((token) => `Bearer ${token}`),
          )
          for (const headers of sentHeaders) {
            expect(headers["x-gateway-key"]).toBe("header")
            expect(headers["x-api-key"]).toBeUndefined()
            expect(headers["x-goog-api-key"]).toBeUndefined()
          }
        }).pipe(
          Effect.provide(
            resolverLayer({
              provider: acmeProvider(),
              identities: identities(() => Effect.sync(() => tokens.shift() ?? "")),
            }),
          ),
        ),
      )
    })

    it.effect("sends the token only in a header that references the provider's identity", () =>
      withConfigEnv({}, () =>
        Effect.gen(function* () {
          const resolver = yield* ModelResolver.Service
          for (const name of packages) {
            const resolved = yield* resolver.resolveModel(
              model(name, {
                providerID: Provider.ID.make("acme-ai"),
                settings: {
                  apiKey: "configured-key",
                  baseURL: `https://gateway.example.com/${name.split("/").at(-1)}`,
                },
                headers: { "x-gateway-key": "{identity:acme}" },
              }),
            )
            const headers = (yield* sent(resolved.model)).headers
            expect(headers["x-gateway-key"]).toBe("header-token")
            expect(headers.authorization).toBeUndefined()
            expect(headers["x-api-key"]).toBeUndefined()
            expect(headers["x-goog-api-key"]).toBeUndefined()
          }
        }).pipe(
          Effect.provide(
            resolverLayer({ provider: acmeProvider(), identities: identities(() => Effect.succeed("token")) }),
          ),
        ),
      ),
    )

    it.effect("fails with the identity's message, and fails closed for an identity no config defines", () =>
      Effect.gen(function* () {
        for (const error of [
          new Identity.SignInRequiredError({ identity: "acme", name: "Acme SSO" }),
          new Identity.NotFoundError({ identity: "acme" }),
        ]) {
          const refused = yield* Effect.gen(function* () {
            const resolver = yield* ModelResolver.Service
            return yield* Effect.flip(resolver.resolveModel(native[0]))
          }).pipe(
            Effect.provide(
              resolverLayer({ provider: acmeProvider(), identities: identities(() => Effect.fail(error)) }),
            ),
          )
          expect(refused).toBeInstanceOf(Integration.AuthorizationError)
          expect(refused.message).toBe(error.message)
        }
        expect(new Identity.NotFoundError({ identity: "acme" }).message).toBe(
          'Identity "acme" isn\'t defined. Add it to "identities" in your config.',
        )
      }),
    )

    it.effect("never sends an identity's token for a provider that doesn't name the identity", () =>
      withConfigEnv({}, () =>
        Effect.gen(function* () {
          const resolver = yield* ModelResolver.Service
          const resolved = yield* resolver.resolveModel({ ...native[0], headers: { "x-gateway-key": "header" } })
          // Its own key, never the identity's token.
          expect((yield* sent(resolved.model)).headers.authorization).toBe("Bearer configured-key")
        }).pipe(
          Effect.provide(
            resolverLayer({
              // Its integration happens to share the identity's name.
              provider: acmeProvider({ integrationID: Integration.ID.make("acme"), experimental: undefined }),
              identities: identities(unused),
              integrations: integrations(() => Effect.undefined),
            }),
          ),
        ),
      ),
    )

    it.effect("sends the token as an AI SDK package's bearer auth, not where the package puts its key", () =>
      Effect.gen(function* () {
        const requests: Array<{ readonly url: string; readonly headers: Headers }> = []
        const outbound = Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            requests.push({
              url: String(input instanceof Request ? input.url : input),
              headers: new Headers(init?.headers),
            })
            return Response.json({ error: { message: "captured" } }, { status: 400 })
          },
          { preconnect: fetch.preconnect },
        )
        const tokens = ["token-1", "token-2"]
        yield* Effect.gen(function* () {
          const aisdk = yield* AISDK.Service
          // A package that sends its key as a header and a query parameter of its own.
          yield* aisdk.hook.sdk((event) => {
            const key = String(event.options.apiKey)
            event.sdk = createOpenAICompatible({
              ...event.options,
              name: String(event.options.name),
              baseURL: String(event.options.baseURL),
              queryParams: { key, "api-version": "1" },
              headers: { ...(event.options.headers as Record<string, string>), "x-goog-api-key": key },
            })
          })
          const resolver = yield* ModelResolver.Service
          // A package with no native equivalent, so it stays on the AI SDK route.
          const selection = model(Provider.aisdk("acme-ai-sdk-provider"), {
            providerID: Provider.ID.make("acme-ai"),
            settings: { apiKey: "configured-key", baseURL: "https://gateway.example.com/v1" },
          })
          for (const _ of tokens.slice()) {
            const resolved = yield* resolver.resolveModel(selection)
            // AI SDK requests go out through the client's HTTP.
            yield* ai.generate({ model: resolved.model, prompt: "Hello" }).pipe(
              Effect.provide(
                AI.layer.pipe(
                  Layer.provide(
                    Layer.succeed(
                      HttpClient.HttpClient,
                      HttpClient.make((request) =>
                        HttpClientRequest.toWeb(request).pipe(
                          Effect.flatMap((web) => Effect.promise(() => outbound(web.url, { headers: web.headers }))),
                          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
                          Effect.orDie,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              Effect.exit,
            )
          }
        }).pipe(
          Effect.provide(
            resolverLayer({
              provider: acmeProvider(),
              identities: identities(() => Effect.sync(() => tokens.shift() ?? "")),
              aisdk: AISDK.locationLayer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, outbound))),
            }),
          ),
        )

        expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
          "Bearer token-1",
          "Bearer token-2",
        ])
        for (const request of requests) {
          const url = new URL(request.url)
          expect(url.origin + url.pathname).toBe("https://gateway.example.com/v1/chat/completions")
          expect(Object.fromEntries(url.searchParams)).toEqual({ "api-version": "1" })
          expect(request.headers.get("x-goog-api-key")).toBeNull()
          expect(Array.from(request.headers.values()).join(" ")).not.toContain(AISDK.IDENTITY_KEY)
          expect(Array.from(request.headers.values()).join(" ")).not.toContain("configured-key")
        }
      }),
    )
  })

  it.effect("keeps native provider environment auth strict when no API key is configured", () =>
    withConfigEnv({}, () =>
      Effect.gen(function* () {
        const resolved = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/google"), {
            settings: { baseURL: "https://google.example.com/v1" },
          }),
        )
        const exit = yield* Effect.exit(sent(resolved))

        expect(exit._tag).toBe("Failure")
      }),
    ),
  )

  it.effect("applies AI SDK settings to native packages instead of passing them as provider options", () =>
    Effect.gen(function* () {
      const chat = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/openai-compatible", { settings: { baseURL: "https://compatible.example/v1" } }),
      )
      yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/custom", {
          settings: {
            region: "test",
            extraBody: { extra: 1, custom: false },
            includeUsage: false,
            name: "Proxy",
            strictJsonSchema: true,
            supportsStructuredOutputs: true,
          },
          body: { custom: true },
        }),
        undefined,
        {
          loadPackage: () =>
            Effect.succeed({
              model: (modelID, settings) => {
                expect(settings).toEqual({
                  region: "test",
                  headers: { "x-test": "header" },
                  body: { extra: 1, custom: true },
                })
                return languageModel({ id: modelID, provider: "package-provider", api: chat.api })
              },
            }),
        },
      )
      const usage = (options: RequestOptions) =>
        ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            ...options,
            settings: { baseURL: "https://compatible.example/v1", apiKey: "key", ...options.settings },
          }),
        ).pipe(
          Effect.flatMap(sent),
          Effect.map((request) =>
            request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined,
          ),
          Effect.map((body) => body.stream_options),
        )
      expect(yield* usage({})).toEqual({ include_usage: true })
      expect(yield* usage({ settings: { includeUsage: false } })).toBeUndefined()
      expect(yield* usage({ settings: { includeUsage: false }, compatibility: { streamUsage: true } })).toEqual({
        include_usage: true,
      })
    }),
  )

  it.effect("uses merged API settings for OpenAI-compatible auth and request defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai-compatible"), {
          canonical: Provider.ID.make("deepseek"),
          compatibility: {
            reasoningField: "vendor_reasoning",
            requireReasoning: true,
            maxTokensField: "max_completion_tokens",
            requireFinishReason: false,
            requireAssistantAfterTool: true,
            requireSignature: false,
          },
          settings: {
            apiKey: "settings-secret",
            baseURL: "https://compatible.example/v1",
            compatibility: "strict",
          },
          headers: {},
          body: {},
        }),
      )
      const request = ai.request({ model: resolved, prompt: "Hello", maxTokens: 10 })
      const prepared = yield* compileRequest(request)
      const headers = (yield* sent(resolved)).headers

      expect(headers.authorization).toBe("Bearer settings-secret")
      expect(resolved.api.name).toBe("chat-completions")
      expect(String(resolved.provider)).toBe("deepseek")
      expect(resolved.api.metadataKey).toBe("deepseek")
      expect(resolved.compatibility?.reasoningField).toBe("vendor_reasoning")
      expect(resolved.compatibility?.requireReasoning).toBe(true)
      expect(resolved.compatibility?.maxTokensField).toBe("max_completion_tokens")
      expect(resolved.compatibility?.requireFinishReason).toBe(false)
      expect(resolved.compatibility?.requireAssistantAfterTool).toBe(true)
      expect(resolved.compatibility?.requireSignature).toBe(false)
      expect(prepared.body).toMatchObject({ max_completion_tokens: 10 })
      expect(prepared.body).not.toHaveProperty("max_tokens")
      expect(resolved.api.baseURL).toBe("https://compatible.example/v1")
      expect(resolved.options?.http?.body).toBeUndefined()
    }),
  )

  it.effect("resolves provider URLs from environment without mutating the catalog model", () =>
    withEnv({ ACME_HOST: "api.acme.test" }, () =>
      Effect.gen(function* () {
        const catalog = model(Provider.aisdk("@ai-sdk/openai-compatible"), {
          settings: { baseURL: "https://${ACME_HOST}/v1" },
        })
        const resolved = yield* ModelResolver.fromCatalogModel(catalog)

        expect(resolved.api.baseURL).toBe("https://api.acme.test/v1")
        expect(catalog.settings?.baseURL).toBe("https://${ACME_HOST}/v1")
      }),
    ),
  )

  it.effect("rejects unresolved variables in constructed provider routes", () =>
    withEnv({ REQUIRED_HOST: undefined }, () =>
      Effect.gen(function* () {
        const failure = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/openai-compatible"), {
            settings: { baseURL: "https://${REQUIRED_HOST}/${REQUIRED_PATH}/v1" },
          }),
        ).pipe(Effect.flip)

        expect(failure).toMatchObject({
          _tag: "SessionRunnerModel.UnresolvedProviderVariablesError",
          providerID: "test-provider",
          modelID: "test-model",
          variables: ["REQUIRED_HOST", "REQUIRED_PATH"],
        })
        expect(failure.message).toBe(
          "Cannot initialize test-provider/test-model: REQUIRED_HOST, REQUIRED_PATH are required to resolve the provider endpoint",
        )
      }),
    ),
  )

  it.effect("overlays selected OpenAI variant settings and bodies", () =>
    Effect.gen(function* () {
      const catalog = model(Provider.aisdk("@ai-sdk/openai"), {
        settings: { baseURL: "https://openai.example/v1" },
        variants: [
          {
            id: VariantID.make("xhigh"),
            settings: {
              reasoningEffort: "xhigh",
              reasoningSummary: "auto",
              include: ["reasoning.encrypted_content"],
            },
            headers: { "x-variant": "high" },
            body: {
              store: false,
              service_tier: "priority",
              temperature: 0.2,
            },
          },
        ],
      })
      const resolved = yield* ModelResolver.resolveModel(
        catalog,
        VariantID.make("xhigh"),
        Credential.Key.make({ type: "key", key: "secret" }),
      )

      expect(resolved.options?.http?.headers).toMatchObject({ "x-test": "header", "x-variant": "high" })
      expect(resolved.options?.http?.body).toEqual({
        custom_extension: { enabled: true },
        store: false,
        service_tier: "priority",
        temperature: 0.2,
      })
      expect(resolved.options?.native).toEqual({
        store: false,
        reasoningEffort: "xhigh",
        reasoningSummary: "auto",
        include: ["reasoning.encrypted_content"],
      })
      const prepared = yield* compileRequest(ai.request({ model: resolved, prompt: "Hello" }))
      expect(prepared.body).toMatchObject({
        include: ["reasoning.encrypted_content"],
        reasoning: { effort: "xhigh", summary: "auto" },
      })
    }),
  )

  it.effect("sends xAI Responses effort variants with reasoning summaries", () =>
    Effect.gen(function* () {
      const base = model("@opencode/ai/providers/xai", { providerID: Provider.ID.make("xai"), modelID: "grok-4.6" })
      const catalog = Info.make({
        ...base,
        variants: Variant.resolve(base, [{ type: "effort", values: ["low", "high"] }]),
      })
      const resolved = yield* ModelResolver.resolveModel(
        catalog,
        VariantID.make("high"),
        Credential.Key.make({ type: "key", key: "secret" }),
      )
      const prepared = yield* compileRequest(ai.request({ model: resolved, prompt: "Hello" }))

      expect(resolved.api.name).toBe("responses")
      expect(prepared.body).toMatchObject({
        reasoning: { effort: "high", summary: "auto" },
        include: ["reasoning.encrypted_content"],
      })
      expect(prepared.body).not.toHaveProperty("reasoning_effort")
    }),
  )

  it.effect("overlays selected OpenAI-compatible variant bodies", () =>
    Effect.gen(function* () {
      const catalog = model(Provider.aisdk("@ai-sdk/openai-compatible"), {
        settings: { baseURL: "https://compatible.example/v1" },
        variants: [
          {
            id: VariantID.make("high"),
            settings: {},
            headers: {},
            body: { store: false, reasoning_effort: "high" },
          },
        ],
      })
      const resolved = yield* ModelResolver.resolveModel(catalog, VariantID.make("high"))

      expect(resolved.options?.http?.body).toEqual({
        custom_extension: { enabled: true },
        store: false,
        reasoning_effort: "high",
      })
    }),
  )

  it.effect("rejects an explicit unavailable variant during model resolution", () =>
    Effect.gen(function* () {
      const catalog = model(Provider.aisdk("@ai-sdk/openai"), {
        settings: { baseURL: "https://openai.example/v1" },
      })
      const failure = yield* ModelResolver.resolveModel(catalog, VariantID.make("unknown")).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "SessionRunnerModel.VariantUnavailableError",
        providerID: "test-provider",
        modelID: "test-model",
        variant: "unknown",
      })
      expect(failure.message).toBe("Variant unavailable for test-provider/test-model: unknown")
    }),
  )

  it.effect("overlays selected Anthropic variant settings", () =>
    Effect.gen(function* () {
      const catalog = model(Provider.aisdk("@ai-sdk/anthropic"), {
        settings: { baseURL: "https://anthropic.example/v1" },
        variants: [
          {
            id: VariantID.make("high"),
            settings: { thinking: { type: "enabled", budgetTokens: 12000 } },
            headers: {},
            body: {},
          },
        ],
      })
      const resolved = yield* ModelResolver.resolveModel(catalog, VariantID.make("high"))

      expect(resolved.options?.http?.body).toEqual({
        custom_extension: { enabled: true },
      })
      expect(resolved.options?.native).toEqual({
        thinking: { type: "enabled", budgetTokens: 12000 },
      })
    }),
  )

  it.effect("maps catalog Anthropic AI SDK models into native routes", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/anthropic"), {
          settings: { baseURL: "https://anthropic.example/v1" },
        }),
      )

      expect(resolved.api).toMatchObject({
        name: "messages",
        metadataKey: "anthropic",
        baseURL: "https://anthropic.example/v1",
      })
    }),
  )

  it.effect("prefers stored credentials over configured auth", () =>
    Effect.gen(function* () {
      const credential = Credential.Key.make({ type: "key", key: "stored-secret" })
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { apiKey: "configured-secret", baseURL: "https://openai.example/v1" },
          headers: {},
          body: {},
        }),
        credential,
      )
      const headers = (yield* sent(resolved)).headers

      expect(headers.authorization).toBe("Bearer stored-secret")
    }),
  )

  it.effect("lets Azure CLI requests past package auth for the Azure plugin to authorize", () =>
    withConfigEnv({}, () =>
      Effect.gen(function* () {
        const credential = Credential.External.make({
          type: "external",
          methodID: Integration.MethodID.make("azure-cli"),
          metadata: { resourceName: "cli-resource" },
        })
        // The Azure plugin projects the credential's resource into provider settings.
        const azure = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/azure"), {
            providerID: Provider.ID.azure,
            settings: { resourceName: "cli-resource" },
            headers: {},
            body: {},
          }),
          credential,
        )
        const foundry = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/anthropic"), {
            providerID: Provider.ID.azure,
            settings: { baseURL: "https://cli-resource.services.ai.azure.com/anthropic/v1" },
            headers: {},
            body: {},
          }),
          credential,
        )
        expect(azure.api.baseURL).toBe("https://cli-resource.openai.azure.com/openai/v1")
        expect((yield* sent(azure)).headers["api-key"]).toBe("azure-cli")
        expect((yield* sent(foundry)).headers.authorization).toBe("Bearer azure-cli")
      }),
    ),
  )

  it.effect("keeps Azure's resource settings out of its models on other packages", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/anthropic-compatible", {
          providerID: Provider.ID.azure,
          settings: {
            baseURL: "https://configured-resource.services.ai.azure.com/anthropic/v1",
            resourceName: "configured-resource",
            apiVersion: "2025-01-01-preview",
          },
          body: {},
        }),
        Credential.Key.make({ type: "key", key: "secret" }),
      )
      const prepared = yield* compileRequest(ai.request({ model: resolved, prompt: "Hello" }))

      expect(prepared.body).not.toHaveProperty("resourceName")
      expect(prepared.body).not.toHaveProperty("apiVersion")
    }),
  )

  it.effect("keeps Vertex's connection settings out of a canonical google-vertex provider's other packages", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/anthropic", {
          providerID: Provider.ID.make("model-garden"),
          canonical: Provider.ID.googleVertex,
          settings: { baseURL: "https://proxy.example.com/v1", project: "my-project", location: "global" },
          body: {},
        }),
        Credential.Key.make({ type: "key", key: "secret" }),
      )
      const prepared = yield* compileRequest(ai.request({ model: resolved, prompt: "Hello" }))

      expect(prepared.body).not.toHaveProperty("location")
      expect(prepared.body).not.toHaveProperty("project")
    }),
  )

  it.effect("maps a v1 config's AI SDK option names onto the native API's typed options", () =>
    Effect.gen(function* () {
      const body = (packageName: string, modelID: string, settings: Info["settings"]) =>
        ModelResolver.fromCatalogModel(
          model(packageName, { modelID, settings: { baseURL: "https://example.test/v1", ...settings }, body: {} }),
          Credential.Key.make({ type: "key", key: "secret" }),
        ).pipe(
          Effect.flatMap((resolved) => compileRequest(ai.request({ model: resolved, prompt: "Hello" }))),
          Effect.map((prepared) => prepared.body),
        )
      const responses = yield* body(Provider.aisdk("@ai-sdk/openai"), "gpt-5", {
        reasoningEffort: "high",
        promptCacheKey: "configured",
        logitBias: { "50256": -100 },
        sendReasoning: true,
      })
      const mistral = yield* body(Provider.aisdk("@ai-sdk/mistral"), "mistral-large", { promptCacheKey: "configured" })
      const groq = yield* body(Provider.aisdk("@ai-sdk/groq"), "openai/gpt-oss-120b", { reasoningFormat: "hidden" })
      // `user` is a Chat Completions field, so it's sent as written though the API doesn't type it.
      const chat = yield* body("@opencode/ai/providers/openai/chat", "gpt-4o", { user: "configured-user" })

      expect(responses).toMatchObject({ reasoning: { effort: "high" } })
      expect(Object.keys(responses as object)).not.toContainEqual(
        expect.stringMatching(/promptCacheKey|logitBias|sendReasoning/),
      )
      expect(mistral).toMatchObject({ prompt_cache_key: "configured" })
      expect(groq).toMatchObject({ include_reasoning: false })
      expect(groq).not.toHaveProperty("reasoningFormat")
      expect(chat).toMatchObject({ user: "configured-user" })
    }),
  )

  it.effect("does not project API key metadata into settings or the request body", () =>
    Effect.gen(function* () {
      // V1 auth.json stored connect-form answers as API key metadata, and the legacy import preserves them there.
      const failure = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/azure"), {
          providerID: Provider.ID.azure,
          modelID: "responses-deployment",
          settings: { apiVersion: "2025-01-01-preview" },
          headers: {},
          body: {},
        }),
        Credential.Key.make({ type: "key", key: "secret", metadata: { resourceName: "migrated-resource" } }),
      ).pipe(Effect.flip)
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/azure"), {
          providerID: Provider.ID.azure,
          modelID: "responses-deployment",
          settings: { apiVersion: "2025-01-01-preview", resourceName: "configured-resource" },
          headers: {},
          body: {},
        }),
        Credential.Key.make({ type: "key", key: "secret", metadata: { resourceName: "migrated-resource" } }),
      )

      expect(failure).toBeInstanceOf(ModelResolver.ModelConfigurationError)
      expect(resolved.api.baseURL).toBe("https://configured-resource.openai.azure.com/openai/v1")
      expect(resolved.options?.http?.body).toBeUndefined()
    }),
  )

  it.effect("does not project OAuth account metadata into the request body", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { baseURL: "https://openai.example/v1" },
          headers: {},
          body: {},
        }),
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "secret",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { server: "https://console.example", orgID: "org_123" },
        }),
      )

      expect(resolved.options?.http?.body).toBeUndefined()
    }),
  )

  it.effect("applies plugin-projected OpenAI endpoint and headers", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/openai", {
          settings: { baseURL: "https://chatgpt.com/backend-api/codex" },
          headers: { "chatgpt-account-id": "acct_123" },
          body: {},
        }),
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("chatgpt-browser"),
          access: "chatgpt-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { accountID: "acct_123" },
        }),
      )
      const request = ai.request({
        model: resolved,
        system: [
          { type: "text", text: "Base instructions." },
          { type: "text", text: "Project instructions." },
        ],
        messages: [Message.user("Hello"), Message.system("Updated instructions.")],
      })
      const prepared = yield* compileRequest(request)
      const headers = (yield* sent(resolved)).headers

      expect(resolved.api).toMatchObject({
        name: "responses",
        baseURL: "https://chatgpt.com/backend-api/codex",
      })
      expect(resolved.options?.http?.headers).toMatchObject({ "chatgpt-account-id": "acct_123" })
      expect(headers.authorization).toBe("Bearer chatgpt-token")
      expect(prepared.body).not.toHaveProperty("instructions")
      expect(prepared.body).toMatchObject({
        input: [
          { role: "developer", content: "Base instructions.\nProject instructions." },
          { role: "user", content: [{ type: "input_text", text: "Hello" }] },
          { role: "developer", content: "Updated instructions." },
        ],
      })
    }),
  )

  it.effect("does not route native OpenAI-compatible packages to the codex backend", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/openai-compatible", {
          settings: { baseURL: "https://compatible.example/v1" },
        }),
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("chatgpt-browser"),
          access: "chatgpt-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { accountID: "acct_123" },
        }),
      )

      expect(resolved.api.name).toBe("chat-completions")
      expect(resolved.api.baseURL).toBe("https://compatible.example/v1")
    }),
  )

  it.effect("maps legacy OpenAI organization and project settings to headers", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { organization: "org_123", project: "proj_123" },
        }),
      )

      expect(resolved.options?.http?.headers).toMatchObject({
        "OpenAI-Organization": "org_123",
        "OpenAI-Project": "proj_123",
      })
    }),
  )

  it.effect("keeps non-ChatGPT OAuth credentials on the configured endpoint", () =>
    Effect.gen(function* () {
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { baseURL: "https://openai.example/v1" },
          headers: {},
          body: {},
        }),
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "oauth-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { accountID: "acct_123" },
        }),
      )
      const headers = (yield* sent(resolved)).headers

      expect(resolved.api.baseURL).toBe("https://openai.example/v1")
      expect(headers.authorization).toBe("Bearer oauth-token")
      expect(headers["chatgpt-account-id"]).toBeUndefined()
    }),
  )

  it.effect("loads dynamic native provider packages through the injected package loader", () =>
    Effect.gen(function* () {
      const native = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { baseURL: "https://openai.example/v1" },
        }),
      )
      const resolved = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/custom", {
          settings: { region: "test" },
          headers: { "x-package": "header" },
          body: { custom: true },
        }),
        undefined,
        {
          loadPackage: (specifier) => {
            expect(specifier).toBe("@opencode/ai/providers/custom")
            return Effect.succeed({
              model: (modelID, settings) => {
                expect(modelID).toBe("api-test-model")
                expect(settings).toEqual({
                  region: "test",
                  headers: { "x-package": "header" },
                  body: { custom: true },
                })
                return languageModel({ id: modelID, provider: "package-provider", api: native.api })
              },
            })
          },
        },
      )

      expect(resolved).toMatchObject({ id: "api-test-model", provider: "test-provider" })
    }),
  )

  it.effect("maps OAuth credentials to native provider auth settings without their metadata", () =>
    Effect.gen(function* () {
      const native = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { baseURL: "https://openai.example/v1" },
        }),
      )
      const credential = Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make("device"),
        access: "oauth-token",
        refresh: "refresh",
        expires: Date.now() + 60_000,
        metadata: { server: "https://console.example", orgID: "org_123", orgName: "Acme" },
      })
      const packages = [
        ["@opencode/ai/providers/google-vertex", "accessToken"],
        ["@opencode/ai/providers/google-vertex/gemini", "accessToken"],
        ["@opencode/ai/providers/google-vertex/interactions", "accessToken"],
        ["@opencode/ai/providers/google-vertex/chat", "accessToken"],
        ["@opencode/ai/providers/google-vertex/responses", "accessToken"],
        ["@opencode/ai/providers/google-vertex/messages", "accessToken"],
        ["@opencode/ai/providers/anthropic", "authToken"],
        ["@opencode/ai/providers/anthropic-compatible", "authToken"],
      ] as const

      yield* Effect.forEach(packages, ([specifier, key]) =>
        ModelResolver.fromCatalogModel(model(specifier, { settings: { apiKey: "configured-key" } }), credential, {
          loadPackage: () =>
            Effect.succeed({
              model: (modelID, settings) => {
                expect(settings).toMatchObject({ [key]: "oauth-token" })
                expect(settings).not.toHaveProperty("apiKey")
                expect(settings).not.toHaveProperty("server")
                expect(settings).not.toHaveProperty("orgID")
                expect(settings).not.toHaveProperty("orgName")
                return languageModel({ id: modelID, provider: "package-provider", api: native.api })
              },
            }),
        }),
      )
    }),
  )

  it.effect("routes supported AISDK catalog packages through native provider packages", () =>
    Effect.gen(function* () {
      const native = yield* ModelResolver.fromCatalogModel(model(Provider.aisdk("@ai-sdk/openai")))
      const packages = [
        [
          "@ai-sdk/openai",
          "@opencode/ai/providers/openai",
          {
            reasoningEffort: "xhigh",
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
          {
            reasoningEffort: "xhigh",
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
        ],
        [
          "@ai-sdk/anthropic",
          "@opencode/ai/providers/anthropic",
          { thinking: { type: "adaptive", display: "summarized" }, effort: "high" },
          { thinking: { type: "adaptive", display: "summarized" }, effort: "high" },
        ],
        [
          "@ai-sdk/cerebras",
          "@opencode/ai/providers/cerebras",
          { reasoningEffort: "high" },
          { reasoningEffort: "high" },
        ],
        [
          "@ai-sdk/deepinfra",
          "@opencode/ai/providers/deepinfra",
          { reasoningEffort: "none" },
          { reasoningEffort: "none" },
        ],
        [
          "@ai-sdk/openai-compatible",
          "@opencode/ai/providers/openai-compatible",
          { reasoningEffort: "high" },
          { reasoningEffort: "high" },
        ],
        [
          "@ai-sdk/google",
          "@opencode/ai/providers/google",
          { thinkingConfig: { thinkingLevel: "high" } },
          { thinkingConfig: { thinkingLevel: "high" } },
        ],
        [
          "@ai-sdk/google-vertex",
          "@opencode/ai/providers/google-vertex",
          { thinkingConfig: { thinkingLevel: "high" } },
          { thinkingConfig: { thinkingLevel: "high" } },
        ],
        [
          "@openrouter/ai-sdk-provider",
          "@opencode/ai/providers/openrouter",
          { reasoning: { effort: "high" } },
          { reasoning: { effort: "high" } },
        ],
        [
          "@ai-sdk/groq",
          "@opencode/ai/providers/groq",
          { reasoningEffort: "high", parallelToolCalls: false },
          { reasoningEffort: "high", parallelToolCalls: false },
        ],
        [
          "@ai-sdk/mistral",
          "@opencode/ai/providers/mistral",
          {
            safePrompt: true,
            documentImageLimit: 4,
            promptCacheKey: "session-123",
            promptMode: "reasoning",
            reasoningEffort: "high",
          },
          {
            safePrompt: true,
            documentImageLimit: 4,
            promptCacheKey: "session-123",
            promptMode: "reasoning",
            reasoningEffort: "high",
          },
        ],
        [
          "@ai-sdk/togetherai",
          "@opencode/ai/providers/togetherai",
          { reasoningEffort: "high" },
          { reasoningEffort: "high" },
        ],
        ["@ai-sdk/xai", "@opencode/ai/providers/xai", { reasoningEffort: "high" }, { reasoningEffort: "high" }],
      ] as const

      yield* Effect.forEach(packages, ([catalogPackage, nativePackage, sourceOptions, providerOptions]) =>
        ModelResolver.fromCatalogModel(
          model(Provider.aisdk(catalogPackage), {
            modelID: "api-model",
            settings: { baseURL: "https://provider.example/v1", ...sourceOptions },
            headers: { "x-provider": "header" },
            body: { custom: true },
          }),
          Credential.Key.make({ type: "key", key: "secret" }),
          {
            loadPackage: (specifier) => {
              expect(specifier).toBe(nativePackage)
              return Effect.succeed({
                model: (modelID, settings) => {
                  expect(modelID).toBe("api-model")
                  expect(settings).toMatchObject({
                    apiKey: "secret",
                    baseURL: "https://provider.example/v1",
                    headers: { "x-provider": "header" },
                    body: { custom: true },
                    ...providerOptions,
                  })
                  return languageModel({ id: modelID, provider: "native-provider", api: native.api })
                },
              })
            },
            loadAISDK: () => Effect.die("AI SDK loader should not be called"),
          },
        ),
      )
    }),
  )

  it.effect("never loads the AI SDK for packages with native implementations", () =>
    Effect.gen(function* () {
      const packages = [
        ["@ai-sdk/alibaba", "@opencode/ai/providers/alibaba/chat", "api-model"],
        ["@ai-sdk/anthropic", "@opencode/ai/providers/anthropic", "api-model"],
        ["@ai-sdk/amazon-bedrock", "@opencode/ai/providers/amazon-bedrock", "api-model"],
        ["@ai-sdk/amazon-bedrock/mantle", "@opencode/ai/providers/amazon-bedrock/mantle/chat", "openai.gpt-oss-120b"],
        ["@ai-sdk/azure", "@opencode/ai/providers/azure/responses", "api-model"],
        ["@ai-sdk/cerebras", "@opencode/ai/providers/cerebras", "api-model"],
        ["@ai-sdk/deepinfra", "@opencode/ai/providers/deepinfra", "api-model"],
        ["@ai-sdk/google", "@opencode/ai/providers/google", "api-model"],
        ["@ai-sdk/google-vertex", "@opencode/ai/providers/google-vertex", "api-model"],
        ["@ai-sdk/google-vertex/anthropic", "@opencode/ai/providers/google-vertex/messages", "claude-sonnet-4-6"],
        ["@ai-sdk/groq", "@opencode/ai/providers/groq", "api-model"],
        ["@ai-sdk/mistral", "@opencode/ai/providers/mistral", "api-model"],
        ["@ai-sdk/openai", "@opencode/ai/providers/openai", "api-model"],
        ["@ai-sdk/openai-compatible", "@opencode/ai/providers/openai-compatible", "api-model"],
        ["@openrouter/ai-sdk-provider", "@opencode/ai/providers/openrouter", "api-model"],
        ["@ai-sdk/togetherai", "@opencode/ai/providers/togetherai", "api-model"],
        ["@ai-sdk/gateway", "@opencode/ai/providers/vercel-ai-gateway", "openai/gpt-5.4"],
        ["@ai-sdk/xai", "@opencode/ai/providers/xai", "api-model"],
        ["ai-gateway-provider", "@opencode/ai/providers/cloudflare-ai-gateway", "xai/grok-4.6"],
      ] as const

      yield* Effect.forEach(packages, ([catalogPackage, nativePackage, modelID]) =>
        ModelResolver.fromCatalogModel(
          model(Provider.aisdk(catalogPackage), {
            modelID,
            settings: { baseURL: "https://provider.example/v1", region: "us-east-1" },
          }),
          undefined,
          {
            loadPackage: (specifier) => {
              expect(specifier).toBe(nativePackage)
              return Effect.succeed({
                model: (id) =>
                  languageModel({
                    id,
                    provider: "native-provider",
                    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
                  }),
              })
            },
            loadAISDK: () => Effect.die(`AI SDK loader called for ${catalogPackage}`),
          },
        ),
      )
    }),
  )

  it.effect("routes Vertex Anthropic catalog models through native Messages", () =>
    Effect.gen(function* () {
      const native = yield* ModelResolver.fromCatalogModel(model(Provider.aisdk("@ai-sdk/openai")))
      const credential = Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make("device"),
        access: "vertex-token",
        refresh: "refresh",
        expires: Date.now() + 60_000,
      })

      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/google-vertex/anthropic"), {
          modelID: "claude-sonnet-4-6",
          settings: {
            location: "eu",
            project: "vertex-project",
            thinking: { type: "adaptive", display: "summarized" },
            effort: "high",
          },
        }),
        credential,
        {
          loadPackage: (specifier) => {
            expect(specifier).toBe("@opencode/ai/providers/google-vertex/messages")
            return Effect.succeed({
              model: (modelID, settings) => {
                expect(modelID).toBe("claude-sonnet-4-6")
                expect(settings).toMatchObject({
                  accessToken: "vertex-token",
                  location: "eu",
                  project: "vertex-project",
                  thinking: { type: "adaptive", display: "summarized" },
                  effort: "high",
                })
                return languageModel({ id: modelID, provider: "native-provider", api: native.api })
              },
            })
          },
          loadAISDK: () => Effect.die("AI SDK loader should not be called"),
        },
      )

      expect(resolved).toMatchObject({ id: "claude-sonnet-4-6", provider: "test-provider" })
    }),
  )

  it.effect("merges mapped OpenRouter headers and body with catalog overlays", () =>
    ModelResolver.fromCatalogModel(
      model(Provider.aisdk("@openrouter/ai-sdk-provider"), {
        settings: {
          appName: "OpenCode",
          appUrl: "https://opencode.ai",
          extraBody: { transforms: ["middle-out"], provider: { sort: "price" } },
        },
        headers: { "X-OpenRouter-Title": "Custom" },
        body: { provider: { only: ["anthropic"] } },
      }),
      undefined,
      {
        loadPackage: () =>
          Effect.succeed({
            model: (modelID, settings) => {
              expect(settings.headers).toEqual({
                "HTTP-Referer": "https://opencode.ai",
                "X-OpenRouter-Title": "Custom",
              })
              expect(settings.body).toEqual({
                transforms: ["middle-out"],
                provider: { sort: "price", only: ["anthropic"] },
              })
              return languageModel({
                id: modelID,
                provider: "openrouter",
                api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
              })
            },
          }),
      },
    ),
  )

  it.effect("merges mapped Mistral headers and body with catalog overlays", () =>
    ModelResolver.fromCatalogModel(
      model(Provider.aisdk("@ai-sdk/mistral"), {
        settings: {
          headers: { "x-factory": "factory", "x-shared": "factory" },
          extraBody: { factory: true, custom: { source: true } },
        },
        headers: { "x-shared": "catalog" },
        body: { custom: { catalog: true } },
      }),
      undefined,
      {
        loadPackage: () =>
          Effect.succeed({
            model: (modelID, settings) => {
              expect(settings.headers).toEqual({
                "x-factory": "factory",
                "x-shared": "catalog",
              })
              expect(settings.body).toEqual({
                factory: true,
                custom: { source: true, catalog: true },
              })
              return languageModel({
                id: modelID,
                provider: "mistral",
                api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
              })
            },
          }),
      },
    ),
  )

  it.effect("loads supported AISDK catalog packages as native routes", () =>
    Effect.gen(function* () {
      const google = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/google"), { settings: { thinkingConfig: { thinkingBudget: 1_024 } } }),
      )
      const openrouter = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@openrouter/ai-sdk-provider"), {
          settings: { reasoning: { effort: "high" } },
        }),
      )
      const cerebras = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/cerebras"), { settings: { reasoningEffort: "high" } }),
      )
      const deepinfra = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/deepinfra"), {
          settings: { baseURL: "https://deepinfra.example/provider-root", reasoningEffort: "none" },
        }),
      )
      const togetherai = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/togetherai"), { settings: { reasoningEffort: "high" } }),
      )
      const groq = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/groq"), {
          settings: { reasoningEffort: "high", parallelToolCalls: false },
        }),
      )
      const mistral = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/mistral"), {
          settings: { safePrompt: true, promptCacheKey: "session-123", reasoningEffort: "high" },
        }),
      )
      const xai = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/xai"), { settings: { reasoningEffort: "high" } }),
      )
      const bedrock = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/amazon-bedrock"), {
          settings: { region: "us-east-1", topP: 0.8, serviceTier: "priority" },
          body: {},
        }),
      )
      const mantle = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/amazon-bedrock/mantle"), {
          modelID: "openai.gpt-oss-120b",
          settings: { region: "us-east-1", topP: 0.6 },
        }),
      )
      const workers = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/cloudflare-workers-ai", {
          modelID: "@cf/meta/llama-3.1-8b-instruct",
          settings: { accountId: "account" },
        }),
        Credential.Key.make({ type: "key", key: "workers-secret" }),
      )

      expect(google.api.name).toBe("generate-content")
      expect(google.options?.native).toEqual({ thinkingConfig: { thinkingBudget: 1_024 } })
      expect(openrouter.api.name).toBe("chat-completions")
      expect(openrouter.options?.native).toEqual({ reasoning: { effort: "high" } })
      expect(cerebras.api.name).toBe("chat-completions")
      expect(cerebras.options?.native).toEqual({ reasoningEffort: "high" })
      expect(String(cerebras.provider)).toBe("test-provider")
      expect(deepinfra.api.name).toBe("chat-completions")
      expect(deepinfra.api.baseURL).toBe("https://deepinfra.example/provider-root/openai")
      expect(deepinfra.options?.native).toEqual({ reasoningEffort: "none" })
      expect(String(deepinfra.provider)).toBe("test-provider")
      expect(togetherai.api.name).toBe("chat-completions")
      expect(togetherai.options?.native).toEqual({ reasoningEffort: "high" })
      expect(String(togetherai.provider)).toBe("test-provider")
      expect(groq.api.name).toBe("chat-completions")
      expect((yield* compileRequest(ai.request({ model: groq, prompt: "Hello", apiKey: "fixture" }))).protocol).toBe(
        "groq-chat",
      )
      expect(groq.options?.native).toEqual({ reasoningEffort: "high", parallelToolCalls: false })
      expect(String(groq.provider)).toBe("test-provider")
      expect(mistral.api.name).toBe("mistral-chat")
      expect(mistral.options?.native).toEqual({
        safePrompt: true,
        promptCacheKey: "session-123",
        reasoningEffort: "high",
      })
      expect(String(mistral.provider)).toBe("test-provider")
      expect(xai.api.name).toBe("responses")
      expect(xai.options?.native).toEqual({
        reasoningEffort: "high",
        store: false,
        include: ["reasoning.encrypted_content"],
      })
      expect(bedrock.api.name).toBe("converse")
      expect(bedrock.options?.topP).toBe(0.8)
      expect(bedrock.options?.http?.body).toEqual({ serviceTier: { type: "priority" } })
      expect(mantle.api.name).toBe("chat-completions")
      expect(mantle.options?.topP).toBe(0.6)
      expect(workers.api.baseURL).toBe("https://api.cloudflare.com/client/v4/accounts/account/ai/v1")
    }),
  )

  it.effect("loads arbitrary AISDK packages through the injected AISDK loader", () =>
    Effect.gen(function* () {
      const native = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { baseURL: "https://openai.example/v1" },
        }),
      )
      const resolved = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/perplexity"), {
          modelID: "perplexity-api-model",
          settings: { project: "test" },
          headers: { "x-aisdk": "header" },
          body: { custom: true },
        }),
        Credential.Key.make({
          type: "key",
          key: "fallback-secret",
          metadata: { accountId: "account" },
        }),
        {
          loadAISDK: (runtime) =>
            Effect.sync(() => {
              expect(runtime).toMatchObject({
                id: "test-model",
                modelID: "perplexity-api-model",
                providerID: "test-provider",
                package: Provider.aisdk("@ai-sdk/perplexity"),
                settings: { project: "test", apiKey: "fallback-secret" },
                headers: { "x-aisdk": "header" },
                body: { custom: true },
              })
              expect(runtime.settings).not.toHaveProperty("accountId")
              return languageModel({
                id: runtime.modelID ?? runtime.id,
                provider: runtime.providerID,
                api: native.api,
              })
            }),
        },
      )

      expect(resolved).toMatchObject({ id: "perplexity-api-model", provider: "test-provider" })
    }),
  )

  it.effect("rejects unresolved variables before loading opaque AISDK packages", () =>
    withEnv({ REQUIRED_HOST: undefined }, () =>
      Effect.gen(function* () {
        const failure = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/perplexity"), {
            settings: { baseURL: "https://${REQUIRED_HOST}/v1" },
          }),
          undefined,
          { loadAISDK: () => Effect.die("AI SDK loader should not be called") },
        ).pipe(Effect.flip)

        expect(failure).toMatchObject({
          _tag: "SessionRunnerModel.UnresolvedProviderVariablesError",
          variables: ["REQUIRED_HOST"],
        })
      }),
    ),
  )

  it.effect("rejects placeholders introduced by environment expansion before loading providers", () =>
    withEnv({ PROVIDER_HOST: "${MISSING_HOST}", MISSING_HOST: undefined }, () =>
      Effect.gen(function* () {
        const failure = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/perplexity"), {
            settings: { baseURL: "https://${PROVIDER_HOST}/v1" },
          }),
          undefined,
          { loadAISDK: () => Effect.die("AI SDK loader should not be called") },
        ).pipe(Effect.flip)

        expect(failure).toMatchObject({
          _tag: "SessionRunnerModel.UnresolvedProviderVariablesError",
          variables: ["MISSING_HOST"],
        })
      }),
    ),
  )

  it.effect("rejects unresolved variables before loading native provider packages", () =>
    withEnv({ REQUIRED_HOST: undefined }, () =>
      Effect.gen(function* () {
        const failure = yield* ModelResolver.fromCatalogModel(
          model(Provider.aisdk("@ai-sdk/google"), {
            settings: { baseURL: "https://${REQUIRED_HOST}/v1" },
          }),
          undefined,
          { loadPackage: () => Effect.die("Native package loader should not be called") },
        ).pipe(Effect.flip)

        expect(failure).toMatchObject({
          _tag: "SessionRunnerModel.UnresolvedProviderVariablesError",
          variables: ["REQUIRED_HOST"],
        })
      }),
    ),
  )

  it.effect("rejects AISDK packages without an available loader", () =>
    Effect.gen(function* () {
      const failure = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/perplexity"), {
          settings: { baseURL: "https://perplexity.example/v1" },
        }),
      ).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "SessionRunnerModel.UnsupportedPackageError",
        providerID: "test-provider",
        modelID: "test-model",
        package: "aisdk:@ai-sdk/perplexity",
      })
      expect(failure.message).toBe("Unsupported package for test-provider/test-model: aisdk:@ai-sdk/perplexity")
    }),
  )

  it.effect("reports provider configuration errors from supported packages", () =>
    Effect.gen(function* () {
      const failure = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/azure"), {
          providerID: Provider.ID.azure,
          modelID: "gpt-5.4-nano",
        }),
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("oauth"),
          access: "oauth-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
        }),
      ).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "SessionRunnerModel.ModelConfigurationError",
        providerID: "azure",
        modelID: "test-model",
        package: "@opencode/ai/providers/azure/responses",
        detail: "Azure requires resourceName or baseURL",
      })
      expect(failure.message).toBe("Cannot initialize azure/test-model: Azure requires resourceName or baseURL")
    }),
  )

  it.effect("distinguishes unexpected constructor failures from configuration errors", () =>
    Effect.gen(function* () {
      const failure = yield* ModelResolver.fromCatalogModel(model("@opencode/ai/providers/custom"), undefined, {
        loadPackage: () =>
          Effect.succeed({
            model: () => {
              throw new Error("custom provider crashed")
            },
          }),
      }).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "SessionRunnerModel.ModelInitializationError",
        phase: "construct",
        detail: "custom provider crashed",
      })
    }),
  )

  it.effect("reports package load and AISDK initialization failures with their causes", () =>
    Effect.gen(function* () {
      const load = yield* ModelResolver.fromCatalogModel(model("@opencode/ai/providers/custom"), undefined, {
        loadPackage: (specifier) =>
          Effect.fail(
            new Provider.LoadError({ package: specifier, cause: new Error(`Provider package ${specifier} is broken`) }),
          ),
      }).pipe(Effect.flip)
      expect(load).toMatchObject({
        _tag: "SessionRunnerModel.ModelInitializationError",
        phase: "load",
        detail: "Provider package @opencode/ai/providers/custom is broken",
      })

      const init = yield* ModelResolver.fromCatalogModel(model(Provider.aisdk("@ai-sdk/perplexity")), undefined, {
        loadAISDK: (runtime) =>
          Effect.fail(
            new AISDK.InitError({ providerID: runtime.providerID, cause: new Error("Perplexity plugin failed") }),
          ),
      }).pipe(Effect.flip)
      expect(init).toMatchObject({
        _tag: "SessionRunnerModel.ModelInitializationError",
        phase: "init",
        detail: "Perplexity plugin failed",
      })
      expect(init.message).toBe("Cannot initialize test-provider/test-model: Perplexity plugin failed")
    }),
  )

  it.effect("drops an empty API key before loading an AISDK package", () =>
    Effect.gen(function* () {
      const native = yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/openai"), {
          settings: { baseURL: "https://openai.example/v1" },
        }),
      )
      yield* ModelResolver.fromCatalogModel(
        model(Provider.aisdk("@ai-sdk/perplexity"), {
          settings: { apiKey: "", baseURL: "https://perplexity.example/v1" },
        }),
        undefined,
        {
          loadAISDK: (runtime) =>
            Effect.sync(() => {
              expect(runtime.settings).not.toHaveProperty("apiKey")
              return native
            }),
        },
      )
    }),
  )

  it.effect("applies provider timeouts to resolved image, video, and decision models", () =>
    Effect.gen(function* () {
      const settings = { apiKey: "secret", timeout: 12_000, headerTimeout: 3_000, chunkTimeout: 4_000 }
      const providerID = Provider.ID.make("timed")
      const canonical = Provider.ID.make("console-timed")
      const entries = [
        model("@opencode/ai/providers/openai/images", { providerID, canonical, modelID: "gpt-image-2", settings }),
        model("@opencode/ai/providers/xai/videos", {
          providerID,
          canonical,
          modelID: "grok-imagine-video-1.5",
          settings,
        }),
        model("@opencode/ai/providers/google/decisions", {
          providerID,
          canonical,
          modelID: "gemini-2.5-flash",
          settings,
        }),
      ].map((entry, index) =>
        Info.make({
          ...entry,
          id: ID.make(["img", "vid", "dec"][index]!),
          type: (["image", "video", "decision"] as const)[index],
        }),
      )
      const provider = Provider.Info.make({
        ...Provider.Info.empty(providerID),
        activation: "enabled",
        settings,
      })
      const resolverLayer = ModelResolver.layer.pipe(
        Layer.provide(noIdentities),
        Layer.provide(Layer.mock(Provider.Service, { get: () => Effect.succeed(provider) })),
        Layer.provide(
          Layer.mock(Model.Service, {
            available: (types) =>
              Effect.succeed(entries.filter((entry) => !types || types.includes(entry.type ?? "chat"))),
          }),
        ),
        Layer.provide(
          Layer.mock(Integration.Service, {
            revision: () => 0,
            connection: {
              active: () => Effect.undefined,
              resolve: () => Effect.die("unused"),
              key: () => Effect.die("unused"),
              external: () => Effect.die("unused"),
              activate: () => Effect.die("unused"),
              remove: () => Effect.die("unused"),
              status: () => Effect.die("unused"),
            },
            oauth: {
              connect: () => Effect.die("unused"),
              status: () => Effect.die("unused"),
              complete: () => Effect.die("unused"),
              cancel: () => Effect.die("unused"),
            },
            command: {
              connect: () => Effect.die("unused"),
              status: () => Effect.die("unused"),
              cancel: () => Effect.die("unused"),
            },
          }),
        ),
        Layer.provide(
          Layer.mock(AISDK.Service, {
            hook: {
              sdk: () => Effect.die("unused"),
              language: () => Effect.die("unused"),
            },
            model: () => Effect.die("unused"),
          }),
        ),
        Layer.provide(Layer.mock(Npm.Service, {})),
        Layer.provide(noIdentities),
      )

      const resolver = yield* ModelResolver.Service.pipe(Effect.provide(resolverLayer))
      const [image, video, decision] = yield* Effect.all([
        resolver.resolveImage({ providerID, id: ID.make("img") }),
        resolver.resolveVideo({ providerID, id: ID.make("vid") }),
        resolver.resolveDecision({ providerID, id: ID.make("dec") }),
      ])

      const expected = { total: 12_000, headers: 3_000, chunk: 4_000 }
      expect(image?.options?.http?.timeout).toEqual(expected)
      expect(video?.options?.http?.timeout).toEqual(expected)
      expect(decision?.options?.http?.timeout).toEqual(expected)
      expect([image?.options?.native, video?.options?.native, decision?.options?.native]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
    }),
  )

  it.effect("waits 10 minutes for headers from Gemini and DeepSeek models unless settings say otherwise", () =>
    Effect.gen(function* () {
      const timeout = (providerID: string, family: string | undefined, settings: Info["settings"] = {}) =>
        ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.make(providerID),
            family,
            settings: { baseURL: "https://compatible.example/v1", apiKey: "secret", ...settings },
          }),
        ).pipe(Effect.map((resolved) => resolved.options?.http?.timeout))

      expect(yield* timeout("google-vertex", "gemini")).toMatchObject({ headers: 600_000 })
      expect(yield* timeout("opencode", "gemini-pro")).toMatchObject({ headers: 600_000 })
      expect(yield* timeout("deepseek", "deepseek-flash")).toMatchObject({ headers: 600_000 })
      expect(yield* timeout("opencode-go", "deepseek-pro")).toMatchObject({ headers: 600_000 })
      expect(yield* timeout("opencode", "claude-sonnet")).toMatchObject({ headers: 300_000 })
      expect(yield* timeout("opencode", undefined)).toMatchObject({ headers: 300_000 })
      expect(yield* timeout("google-vertex", "gemini", { headerTimeout: 120_000 })).toMatchObject({ headers: 120_000 })
      expect(yield* timeout("deepseek", "deepseek-flash", { headerTimeout: false })).toMatchObject({ headers: false })
    }),
  )

  it.effect("defaults opencode and opencode-go models on https opencode.ai hosts to gzip", () =>
    withEnv({ OPENCODE_DISABLE_GZIP: undefined }, () =>
      Effect.gen(function* () {
        const go = Provider.ID.make("opencode-go")
        const hosted = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.opencode,
            modelID: "chat",
            settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "secret" },
          }),
        )
        const goHosted = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: go,
            modelID: "go-chat",
            settings: { baseURL: "https://dev.opencode.ai/inference/go/openai/v1", apiKey: "secret" },
          }),
        )
        expect(hosted.options?.http?.encoding).toBe("gzip")
        expect(goHosted.options?.http?.encoding).toBe("gzip")
      }),
    ),
  )

  it.effect("skips default gzip for non-opencode hosts, variant proxies, and other providers", () =>
    withEnv({ OPENCODE_DISABLE_GZIP: undefined }, () =>
      Effect.gen(function* () {
        const localModel = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.opencode,
            settings: { baseURL: "http://127.0.0.1:8080/v1", apiKey: "secret" },
          }),
        )
        const insecureHost = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.opencode,
            settings: { baseURL: "http://opencode.ai/inference/openai/v1", apiKey: "secret" },
          }),
        )
        const variantProxy = yield* ModelResolver.resolveModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.opencode,
            settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "secret" },
            variants: [
              {
                id: VariantID.make("local"),
                settings: { baseURL: "http://127.0.0.1:9090/v1" },
                headers: {},
                body: {},
              },
            ],
          }),
          VariantID.make("local"),
        )
        const canonicalHosted = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.make("my-zen"),
            canonical: Provider.ID.opencode,
            settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "secret" },
          }),
        )
        const canonicalProxy = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.make("my-zen"),
            canonical: Provider.ID.opencode,
            settings: { baseURL: "https://proxy.internal/v1", apiKey: "secret" },
          }),
        )
        const otherProvider = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai", {
            providerID: Provider.ID.openai,
            settings: { baseURL: "https://api.openai.com/v1", apiKey: "secret" },
          }),
        )

        expect(localModel.options?.http?.encoding).toBeUndefined()
        expect(insecureHost.options?.http?.encoding).toBeUndefined()
        expect(variantProxy.options?.http?.encoding).toBeUndefined()
        expect(canonicalHosted.options?.http?.encoding).toBe("gzip")
        expect(canonicalProxy.options?.http?.encoding).toBeUndefined()
        expect(otherProvider.options?.http?.encoding).toBeUndefined()
      }),
    ),
  )

  it.effect("respects explicit encoding overrides and OPENCODE_DISABLE_GZIP", () =>
    withEnv({ OPENCODE_DISABLE_GZIP: undefined }, () =>
      Effect.gen(function* () {
        const disabled = yield* ModelResolver.fromCatalogModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.opencode,
            settings: { baseURL: "https://opencode.ai/inference/openai/v1", encoding: "none", apiKey: "secret" },
          }),
        )
        const variantDisabled = yield* ModelResolver.resolveModel(
          model("@opencode/ai/providers/openai-compatible", {
            providerID: Provider.ID.opencode,
            settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "secret" },
            variants: [
              {
                id: VariantID.make("plain"),
                settings: { encoding: "none" },
                headers: {},
                body: {},
              },
            ],
          }),
          VariantID.make("plain"),
        )
        expect(disabled.options?.http?.encoding).toBe("none")
        expect(variantDisabled.options?.http?.encoding).toBe("none")
      }),
    ).pipe(
      Effect.andThen(
        withEnv({ OPENCODE_DISABLE_GZIP: "1" }, () =>
          Effect.gen(function* () {
            const envDisabled = yield* ModelResolver.fromCatalogModel(
              model("@opencode/ai/providers/openai-compatible", {
                providerID: Provider.ID.opencode,
                settings: { baseURL: "https://opencode.ai/inference/openai/v1", apiKey: "secret" },
              }),
            )
            const explicitGzip = yield* ModelResolver.fromCatalogModel(
              model("@opencode/ai/providers/openai-compatible", {
                providerID: Provider.ID.opencode,
                settings: { baseURL: "https://opencode.ai/inference/openai/v1", encoding: "gzip", apiKey: "secret" },
              }),
            )
            expect(envDisabled.options?.http?.encoding).toBeUndefined()
            expect(explicitGzip.options?.http?.encoding).toBe("gzip")
          }),
        ),
      ),
    ),
  )

  it.effect("resolves legacy openai-compatible-responses to the same Responses request as the nested path", () =>
    Effect.gen(function* () {
      const options = {
        providerID: Provider.ID.make("example"),
        settings: {
          apiKey: "secret",
          baseURL: "https://responses.example.test/v1",
          reasoningEffort: "low",
        },
        headers: { "x-application": "opencode" },
        body: { service_tier: "priority" },
      }
      const legacy = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/openai-compatible-responses", options),
      )
      const nested = yield* ModelResolver.fromCatalogModel(
        model("@opencode/ai/providers/openai-compatible/responses", options),
      )

      expect(legacy.api.name).toBe("responses")
      expect(legacy.api.baseURL).toBe("https://responses.example.test/v1")

      const [legacyRequest, nestedRequest] = yield* Effect.all([sent(legacy), sent(nested)])
      const [legacyWeb, nestedWeb] = yield* Effect.all([
        HttpClientRequest.toWeb(legacyRequest).pipe(Effect.orDie),
        HttpClientRequest.toWeb(nestedRequest).pipe(Effect.orDie),
      ])
      const [legacyBody, nestedBody] = yield* Effect.promise(() => Promise.all([legacyWeb.text(), nestedWeb.text()]))

      expect(legacyWeb.method).toBe("POST")
      expect(legacyWeb.url).toBe("https://responses.example.test/v1/responses")
      expect(legacyWeb.url).toBe(nestedWeb.url)
      expect(legacyWeb.method).toBe(nestedWeb.method)
      const headers = (request: Request) =>
        Object.fromEntries(
          [...request.headers.entries()].filter(
            ([key]) => key !== "b3" && key !== "traceparent" && key !== "tracestate",
          ),
        )
      expect(headers(legacyWeb)).toEqual(headers(nestedWeb))
      expect(legacyBody).toBe(nestedBody)
    }),
  )

  it.effect("reports whether a catalog model declares a provider package", () =>
    Effect.sync(() => {
      expect(ModelResolver.hasPackage(model(Provider.aisdk("@ai-sdk/openai")))).toBe(true)
      expect(ModelResolver.hasPackage(model("@opencode/ai/providers/custom"))).toBe(true)
      expect(ModelResolver.hasPackage(model(undefined))).toBe(false)
    }),
  )
})

describe("ModelResolver routes", () => {
  const leaf = (providerID: string) =>
    model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make(providerID),
      modelID: "luna",
      settings: { apiKey: "key" },
    })

  const routed = (leaves: ReadonlyArray<ReturnType<typeof leaf>>, definition: Record<string, unknown>) => {
    const targets = leaves.map((item) => ModelRoute.ref({ providerID: item.providerID, model: item.id }))
    return Info.make({
      ...model(undefined),
      providerID: ModelRoute.PROVIDER_ID,
      id: ID.make("pool"),
      settings: {
        [ModelRoute.SETTING]: {
          id: "pool",
          targets,
          targetVariants: targets.map(() => ({})),
          health: ModelRoute.policy(),
          attempts: 1,
          ...definition,
        },
      },
    })
  }

  const withResolver = <A, E>(
    leaves: ReadonlyArray<ReturnType<typeof leaf>>,
    run: (resolver: ModelResolver.Interface) => Effect.Effect<A, E>,
    integration?: unknown,
    dataDir?: string,
    defaultModel?: Info,
  ) => {
    const provider = Provider.Info.make({
      ...Provider.Info.empty(leaves[0].providerID),
      activation: "enabled",
      package: Provider.aisdk("@ai-sdk/openai"),
      settings: { apiKey: "key" },
    })
    const layer = ModelResolver.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Provider.Service, { get: () => Effect.succeed(provider) }),
          Layer.mock(Model.Service, {
            get: (providerID, id) =>
              Effect.succeed(leaves.find((item) => item.providerID === providerID && item.id === id)),
            all: () => Effect.succeed(leaves),
            default: () => Effect.succeed(defaultModel),
            available: () => Effect.succeed(leaves),
          }),
          Layer.mock(
            Integration.Service,
            (integration ?? {
              revision: () => 0,
              connection: { active: () => Effect.undefined },
            }) as never,
          ),
          Layer.mock(Npm.Service, {}),
          noIdentities,
          Layer.mock(AISDK.Service, {} as never),
          Layer.succeed(Global.Service, Global.make(dataDir === undefined ? {} : { data: dataDir })),
        ),
      ),
    )
    return withConfigEnv({}, () =>
      Effect.gen(function* () {
        return yield* run(yield* ModelResolver.Service)
      }).pipe(Effect.provide(layer)),
    )
  }

  const ordered = {
    nodes: [{ selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] }],
  }
  const single = { nodes: [{ selection: "ordered", weights: [1], children: [{ leaf: 0 }] }] }
  const targetOf = (resolved: ModelResolver.Resolved) => String(resolved.routing?.target.providerID)

  it.effect("carries each target's declared cache format into the resolved model's compatibility", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], {
      ...ordered,
      targetCacheFormats: [{ cacheFormat: "anthropic" }, { cacheFormat: "alibaba" }],
    })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(route)
        expect(first.model.capabilities).toMatchObject({
          cache: { explicit: { targets: ["tools", "system", "messages"] } },
        })
        const next = yield* first.routing!.fallback()
        expect(next?.model.capabilities).toMatchObject({ cache: { explicit: { targets: ["system", "messages"] } } })
      }),
    )
  })

  it.effect("carries the route's declared system prompt into the resolution (#1413)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered, system: "You are a persona." })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(route)
        expect(first.routing?.system).toBe("You are a persona.")
        const next = yield* first.routing!.fallback()
        expect(next?.routing?.system).toBe("You are a persona.")
      }),
    )
  })

  // #1720: a configured provider route registers direct-addressing models under its own
  // provider id; the resolver routes any definition-carrying model, whatever its provider.
  it.effect("resolves a direct provider-route model through its members and falls over (#1720)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const direct = Info.make({
      ...routed([a, b], { ...ordered, id: "mistral-plan/luna" }),
      providerID: Provider.ID.make("mistral-plan"),
      id: ID.make("luna"),
    })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(direct)
        expect(targetOf(first)).toBe("pa")
        expect(first.routing?.routeID).toBe(ID.make("mistral-plan/luna"))
        const next = yield* first.routing!.fallback()
        expect(next ? targetOf(next) : undefined).toBe("pb")
      }),
    )
  })

  // #7073: a session launched on a bare provider model got no routing, so the
  // runner's failover cascade never engaged and a startup provider error was
  // terminal. When a configured route lists the direct model as a target, the
  // direct resolution carries that route's routing and its fallback enters
  // the route cascade behind the direct target.
  it.effect("attaches the containing route to a direct model so startup errors can fail over (#7073)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const route = routed([a, b], { ...ordered })
    return withResolver([a, b, c, route], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(a)
        expect(String(first.ref.providerID)).toBe("pa")
        expect(first.routing?.routeID).toBe(ID.make("pool"))
        expect(targetOf(first)).toBe("pa")
        const next = yield* first.routing!.fallback()
        expect(next ? targetOf(next) : undefined).toBe("pb")
        const plain = yield* resolver.resolveModel(c)
        expect(plain.routing).toBeUndefined()
      }),
    )
  })

  // #2382: the direct attachment's fallback was missing the last-resort pass
  // the routed fallback ends with (#7073), so a direct launch whose route's
  // remaining targets were all cooling died on its first startup error.
  it.effect(
    "direct fallback seats a last-resort candidate when every remaining route target is cooling (#2382)",
    () => {
      ModelRoute.resetHealth()
      const a = leaf("pa")
      const b = leaf("pb")
      const c = leaf("pc")
      const route = routed([a, b, c], { ...ordered })
      const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
      const targetC = ModelRoute.ref({ providerID: "pc", model: c.id })
      return withResolver([a, b, c, route], (resolver) =>
        Effect.gen(function* () {
          const first = yield* resolver.resolveModel(a)
          expect(first.routing?.routeID).toBe(ID.make("pool"))
          // Both remaining targets wall off with failure benches: no ready
          // candidate remains in the route or any parent.
          ModelRoute.failed(targetB, ModelRoute.policy(), Date.now())
          ModelRoute.failed(targetC, ModelRoute.policy(), Date.now())
          const next = yield* first.routing!.fallback()
          expect(next).toBeDefined()
          expect(["pb", "pc"]).toContain(targetOf(next!))
        }),
      )
    },
  )

  it.effect("direct fallback still refuses when only quota-dead targets remain (#2382)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const route = routed([a, b, c], { ...ordered })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    const targetC = ModelRoute.ref({ providerID: "pc", model: c.id })
    return withResolver([a, b, c, route], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(a)
        expect(first.routing?.routeID).toBe(ID.make("pool"))
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { quota: true })
        ModelRoute.failed(targetC, ModelRoute.policy(), Date.now(), { quota: true })
        const next = yield* first.routing!.fallback()
        expect(next).toBeUndefined()
      }),
    )
  })

  it.effect("names the provider-route id when a direct provider-route model has no targets (#1720)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const direct = Info.make({
      ...routed([a], { ...single, targets: [], targetVariants: [], nodes: [], id: "mistral-plan/luna" }),
      providerID: Provider.ID.make("mistral-plan"),
      id: ID.make("luna"),
    })
    return withResolver([a], (resolver) =>
      Effect.gen(function* () {
        const error = yield* resolver.resolveModel(direct).pipe(Effect.flip)
        expect(error.message).toBe("No model is available for route mistral-plan/luna")
      }),
    )
  })

  it.effect("a target's declared cache format overrides the model's own compatibility", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      compatibility: { cacheFormat: "alibaba" },
    })
    const route = routed([a], { ...single, targetCacheFormats: [{ cacheFormat: "anthropic" }] })
    return withResolver([a], (resolver) =>
      Effect.gen(function* () {
        const resolved = yield* resolver.resolveModel(route)
        expect(resolved.model.capabilities).toMatchObject({
          cache: { explicit: { targets: ["tools", "system", "messages"] } },
        })
      }),
    )
  })

  // #1014 PR2: a session seated on a sub-route re-enters through a parent route
  // that nests it when the sub-route exhausts, instead of dying on the sub-route.
  const routeAs = (id: string, leaves: ReadonlyArray<ReturnType<typeof leaf>>, extra: Record<string, unknown>) => {
    const targets = leaves.map((item) => ModelRoute.ref({ providerID: item.providerID, model: item.id }))
    return Info.make({
      ...model(undefined),
      providerID: ModelRoute.PROVIDER_ID,
      id: ID.make(id),
      settings: {
        [ModelRoute.SETTING]: {
          id,
          targets,
          targetVariants: targets.map(() => ({})),
          health: ModelRoute.policy(),
          attempts: 1,
          ...extra,
        },
      },
    })
  }

  const withCascadeResolver = <A, E>(
    leaves: ReadonlyArray<ReturnType<typeof leaf>>,
    routes: ReadonlyArray<ReturnType<typeof routeAs>>,
    run: (resolver: ModelResolver.Interface) => Effect.Effect<A, E>,
    integration?: unknown,
  ) => {
    const provider = Provider.Info.make({
      ...Provider.Info.empty(leaves[0].providerID),
      activation: "enabled",
      package: Provider.aisdk("@ai-sdk/openai"),
      settings: { apiKey: "key" },
    })
    const catalog = [...routes, ...leaves]
    const layer = ModelResolver.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Provider.Service, { get: () => Effect.succeed(provider) }),
          Layer.mock(Model.Service, {
            get: (providerID, id) =>
              Effect.succeed(catalog.find((item) => item.providerID === providerID && item.id === id)),
            available: () => Effect.succeed(catalog),
            all: () => Effect.succeed(catalog),
          }),
          Layer.mock(
            Integration.Service,
            (integration ?? {
              revision: () => 0,
              connection: { active: () => Effect.undefined },
            }) as never,
          ),
          Layer.mock(Npm.Service, {}),
          noIdentities,
          Layer.mock(AISDK.Service, {} as never),
        ),
      ),
    )
    return withConfigEnv({}, () =>
      Effect.gen(function* () {
        return yield* run(yield* ModelResolver.Service)
      }).pipe(Effect.provide(layer)),
    )
  }

  const subAndParent = () => {
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const sub = routeAs("sub", [a, b], {
      nodes: [{ selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] }],
    })
    const parent = routeAs("parent", [a, b, c], {
      nodes: [
        { selection: "ordered", weights: [1, 1], children: [{ node: 1 }, { leaf: 2 }] },
        { routeID: "sub", selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] },
      ],
    })
    return { a, b, c, sub, parent }
  }

  it.effect("cascades to the nesting parent route when a sub-route's fallback exhausts (#1014)", () => {
    ModelRoute.resetHealth()
    const { a, b, c, sub, parent } = subAndParent()
    return withCascadeResolver([a, b, c], [sub, parent], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(sub)
        expect(String(first.routing?.routeID)).toBe("sub")
        expect(targetOf(first)).toBe("pa")
        const second = yield* first.routing!.fallback()
        expect(String(second?.routing?.routeID)).toBe("sub")
        expect(targetOf(second!)).toBe("pb")
        // The sub-route is exhausted: the cascade re-enters through the parent,
        // whose only untried leaf is the one outside the nested subtree.
        const third = yield* second!.routing!.fallback()
        expect(String(third?.routing?.routeID)).toBe("parent")
        expect(targetOf(third!)).toBe("pc")
        // Every candidate in the chain has been tried: the cascade stops cleanly.
        const fourth = yield* third!.routing!.fallback()
        expect(fourth).toBeUndefined()
      }),
    )
  })

  // #10367 design point 1: the within-call tried set is keyed provider / model /
  // effort. One model, two pools: the sub pool serves it at xhigh by default,
  // the nesting parent pool at medium. The xhigh leg's failure (a request-shape
  // rejection is the motivating case) must not skip the medium leg in the same
  // call's walk — under the old provider/model key the parent's only leaf was
  // seeded tried and the walk ended. Once both efforts are tried the walk does
  // stop: the same effort reached again still prunes.
  it.effect("a failure at one effort does not skip the same model at another effort in the same walk (#10367)", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: [{ id: VariantID.make("xhigh") }, { id: VariantID.make("medium") }],
    })
    const sub = routeAs("sub", [a], {
      nodes: [{ selection: "ordered", weights: [1], children: [{ leaf: 0 }] }],
      targetVariants: [{ default: VariantID.make("xhigh") }],
    })
    const parent = routeAs("parent", [a], {
      nodes: [
        { selection: "ordered", weights: [1], children: [{ node: 1 }] },
        { routeID: "sub", selection: "ordered", weights: [1], children: [{ leaf: 0 }] },
      ],
      targetVariants: [{ default: VariantID.make("medium") }],
    })
    return withCascadeResolver([a], [sub, parent], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(sub)
        expect(String(first.routing?.routeID)).toBe("sub")
        expect(targetOf(first)).toBe("pa")
        expect(first.routing?.target.variant).toBe(VariantID.make("xhigh"))
        // The xhigh leg failed: the cascade climbs to the parent, whose pool
        // serves the same model at medium — a leg this walk has not tried.
        const second = yield* first.routing!.fallback()
        expect(String(second?.routing?.routeID)).toBe("parent")
        expect(targetOf(second!)).toBe("pa")
        expect(second?.routing?.target.variant).toBe(VariantID.make("medium"))
        // Both efforts are now tried: the walk stops rather than re-dealing
        // either leg.
        const third = yield* second!.routing!.fallback()
        expect(third).toBeUndefined()
      }),
    )
  })

  // #7073 case (b): the session's route nests a leaf group (a provider route with
  // two members) and a sibling leaf outside the group. The first target fails with
  // an Authentication error and fails over inside the group; the second fails with
  // an unclassified InvalidRequest (HTTP 404). The cascade must continue to the
  // sibling leaf in the same route — in the incident it stopped at the 404 even
  // though candidates remained, and the session died.
  const groupAndSibling = (selection: "ordered" | "weighted") => {
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const d = leaf("pd")
    const sub = routeAs("sub", [a, b, c], {
      nodes: [
        { selection, weights: [1, 1], children: [{ node: 1 }, { leaf: 2 }] },
        { routeID: "leafgroup", selection, weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] },
      ],
    })
    const parent = routeAs("parent", [a, b, c, d], {
      nodes: [
        { selection: "ordered", weights: [1, 1], children: [{ node: 1 }, { leaf: 3 }] },
        {
          routeID: "sub",
          selection: "ordered",
          weights: [1, 1, 1],
          children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }],
        },
      ],
    })
    return { a, b, c, d, sub, parent }
  }

  it.effect(
    "case (b): a failover inside a nested group continues to the sibling leaf in the same route (#7073)",
    () => {
      ModelRoute.resetHealth()
      const { a, b, c, d, sub, parent } = groupAndSibling("ordered")
      return withCascadeResolver([a, b, c, d], [sub, parent], (resolver) =>
        Effect.gen(function* () {
          const first = yield* resolver.resolveModel(sub)
          expect(String(first.routing?.routeID)).toBe("sub")
          expect(targetOf(first)).toBe("pa")
          // First target fails (Authentication): failover stays inside the group.
          const second = yield* first.routing!.fallback()
          expect(String(second?.routing?.routeID)).toBe("sub")
          expect(targetOf(second!)).toBe("pb")
          // Second target fails (unclassified InvalidRequest 404): the group is
          // exhausted, but the route's sibling leaf outside the group must serve.
          const third = yield* second!.routing!.fallback()
          expect(String(third?.routing?.routeID)).toBe("sub")
          expect(targetOf(third!)).toBe("pc")
          // Only once the whole route is exhausted does the cascade climb to the parent.
          const fourth = yield* third!.routing!.fallback()
          expect(String(fourth?.routing?.routeID)).toBe("parent")
          expect(targetOf(fourth!)).toBe("pd")
          const fifth = yield* fourth!.routing!.fallback()
          expect(fifth).toBeUndefined()
        }),
      )
    },
  )

  it.effect(
    "case (b) weighted: a failover inside a nested weighted group continues to the sibling leaf (#7073)",
    () => {
      ModelRoute.resetHealth()
      const { a, b, c, d, sub, parent } = groupAndSibling("weighted")
      return withCascadeResolver([a, b, c, d], [sub, parent], (resolver) =>
        Effect.gen(function* () {
          const first = yield* resolver.resolveModel(sub)
          expect(String(first.routing?.routeID)).toBe("sub")
          const seen = new Set<string>([targetOf(first)])
          const second = yield* first.routing!.fallback()
          expect(second).toBeDefined()
          seen.add(targetOf(second!))
          // After both group members are tried, the sibling leaf must be produced
          // by the next fallback regardless of weighted draw order inside the group.
          const third = yield* second!.routing!.fallback()
          expect(third).toBeDefined()
          expect(seen.has(targetOf(third!))).toBe(false)
          expect(["pa", "pb", "pc"]).toContain(targetOf(third!))
          expect(targetOf(third!)).toBe("pc")
        }),
      )
    },
  )

  // #7073 case (b), incident order: the route's first child is a plain leaf
  // (the _claude target), then a provider-route group with two members
  // (opencode-go.drewrypope, opencode-go.popesdrew), then a sibling leaf.
  // Auth failover leaf -> group member 1 worked in the incident; the 404 on
  // group member 1 then had to continue to group member 2 — it did not.
  it.effect("case (b) incident order: leaf -> provider group member 1 -> member 2 -> sibling (#7073)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const d = leaf("pd")
    const sub = routeAs("sub", [a, b, c, d], {
      nodes: [
        { selection: "ordered", weights: [1, 1, 1], children: [{ leaf: 0 }, { node: 1 }, { leaf: 3 }] },
        {
          providerRoute: "opencode-go-plans",
          selection: "ordered",
          weights: [1, 1],
          children: [{ leaf: 1 }, { leaf: 2 }],
        },
      ],
    })
    return withCascadeResolver([a, b, c, d], [sub], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(sub)
        expect(targetOf(first)).toBe("pa")
        const second = yield* first.routing!.fallback()
        expect(targetOf(second!)).toBe("pb")
        const third = yield* second!.routing!.fallback()
        expect(targetOf(third!)).toBe("pc")
        const fourth = yield* third!.routing!.fallback()
        expect(targetOf(fourth!)).toBe("pd")
        const fifth = yield* fourth!.routing!.fallback()
        expect(fifth).toBeUndefined()
      }),
    )
  })

  // #7073 case (b), route-store verdict: at the 404's fallback every untried
  // target in the route was cooling or quota-walled (popesdrew's credential
  // benched ~7.8h, the luna credential ~57s out), so the ready-only fallback
  // returned undefined and the turn died — while initial resolution would
  // have seated a last-resort candidate rather than refuse. The fallback
  // cascade now ends with the same last-resort pass.
  it.effect("case (b): fallback seats a last-resort candidate when every remaining target is walled (#7073)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const walled = routeAs("pool", [a, b, c], {
      nodes: [{ selection: "ordered", weights: [1, 1, 1], children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }] }],
    })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    const targetC = ModelRoute.ref({ providerID: "pc", model: c.id })
    return withCascadeResolver([a, b, c], [walled], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(walled)
        expect(targetOf(first)).toBe("pa")
        // Both remaining targets wall off with failure benches (the incident's
        // walls were credential/target cooldowns, not quota verdicts): no
        // ready candidate remains anywhere.
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now())
        ModelRoute.failed(targetC, ModelRoute.policy(), Date.now())
        // The fallback seats a last-resort candidate instead of refusing.
        const second = yield* first.routing!.fallback()
        expect(second).toBeDefined()
        expect(["pb", "pc"]).toContain(targetOf(second!))
        // Progression continues through the usable set and then terminates.
        const third = yield* second!.routing!.fallback()
        expect(third).toBeDefined()
        expect(targetOf(third!)).not.toBe(targetOf(second!))
        const fourth = yield* third!.routing!.fallback()
        expect(fourth).toBeUndefined()
      }),
    )
  })

  it.effect("case (b): the last resort prefers a merely-cooling target over a quota-dead one (#7073)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const walled = routeAs("pool", [a, b, c], {
      nodes: [{ selection: "ordered", weights: [1, 1, 1], children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }] }],
    })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    const targetC = ModelRoute.ref({ providerID: "pc", model: c.id })
    return withCascadeResolver([a, b, c], [walled], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(walled)
        expect(targetOf(first)).toBe("pa")
        // pb is quota-dead; pc is only failure-cooling. The last resort must
        // seat pc — quota-dead targets are de-preferred in every scope.
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { quota: true })
        ModelRoute.failed(targetC, ModelRoute.policy(), Date.now())
        const second = yield* first.routing!.fallback()
        expect(second).toBeDefined()
        expect(targetOf(second!)).toBe("pc")
      }),
    )
  })

  // Ported from model-route-mock-provider.test.ts (#1806): the incident's fatal
  // resolution happened one altitude up — a wall inside the nested route, then the
  // chain re-resolving the parent. The route-level driver deliberately does not
  // reproduce the resolver cascade; this harness does.
  it.effect(
    "route chains: a wall inside a nested route does not strand the parent route's untried members (#1806)",
    () => {
      ModelRoute.resetHealth()
      const { a, b, c, sub, parent } = subAndParent()
      const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
      const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
      return withCascadeResolver([a, b, c], [sub, parent], (resolver) =>
        Effect.gen(function* () {
          const first = yield* resolver.resolveModel(sub)
          expect(String(first.routing?.routeID)).toBe("sub")
          expect(targetOf(first)).toBe("pa")
          // The wall lands inside the nested route mid-session: both of the sub-route's
          // members are quota-benched, so the sub-route has no servable target.
          ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { quota: true })
          ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { quota: true })
          // The fallback cascades to the parent instead of dying on the sub-route, and
          // the parent's untried healthy member serves — no no-candidates resolution.
          const rescued = yield* first.routing!.fallback()
          expect(String(rescued?.routing?.routeID)).toBe("parent")
          expect(targetOf(rescued!)).toBe("pc")
          // Everything in the chain is now tried or walled: the cascade stops cleanly.
          const done = yield* rescued!.routing!.fallback()
          expect(done).toBeUndefined()
        }),
      )
    },
  )

  it.effect(
    "route chains: a nested member whose active credential is walled serves on its sibling credential (#1806)",
    () => {
      ModelRoute.resetHealth()
      const { a, b, c, sub, parent } = subAndParent()
      const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
      const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
      const activated: string[] = []
      let activeB = "cred-a"
      const conn = (id: string) => ({
        type: "credential" as const,
        id: Credential.ID.make(id),
        label: id,
        method: "key" as const,
      })
      const integration = {
        revision: () => 0,
        get: (id: Integration.ID) =>
          Effect.succeed({ id, connections: String(id) === "pb" ? [conn("cred-a"), conn("cred-b")] : [] }),
        connection: {
          active: (id: Integration.ID) => Effect.succeed(String(id) === "pb" ? conn(activeB) : undefined),
          resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
          activate: (id: Credential.ID) =>
            Effect.sync(() => {
              activated.push(String(id))
              activeB = String(id)
            }),
        },
      }
      return withCascadeResolver(
        [a, b, c],
        [sub, parent],
        (resolver) =>
          Effect.gen(function* () {
            const first = yield* resolver.resolveModel(sub)
            expect(targetOf(first)).toBe("pa")
            // pa walls mid-session; pb's *active* credential is known-full, but its
            // stored sibling is healthy — pb must not be judged by cred-a alone.
            ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { quota: true })
            ModelRoute.observeCredentialQuota(targetB, "cred-a", {
              planID: "pb-plan",
              window: "monthly",
              providerID: "pb",
              percent: 100,
              remaining: 0,
              resetAt: Date.now() + 3_600_000,
              observedAt: Date.now(),
              stale: false,
            })
            const rescued = yield* first.routing!.fallback()
            expect(String(rescued?.routing?.routeID)).toBe("sub")
            expect(targetOf(rescued!)).toBe("pb")
            expect(String(rescued?.routing?.credentialID)).toBe("cred-b")
            expect(activated).toEqual(["cred-b"])
          }),
        integration,
      )
    },
  )

  it.effect("cascades on initial resolution when a sub-route has no servable target (#1014)", () => {
    ModelRoute.resetHealth()
    const { a, b, c, sub, parent } = subAndParent()
    // The sub-route's leaves are not in the catalog the resolver can load, so the
    // within-route pass selects and discards both, then the parent serves its
    // remaining leaf with the tried leaves excluded by ref.
    return withCascadeResolver([c], [sub, parent], (resolver) =>
      Effect.gen(function* () {
        const resolved = yield* resolver.resolveModel(sub)
        expect(String(resolved.routing?.routeID)).toBe("parent")
        expect(targetOf(resolved)).toBe("pc")
        expect(String(a.providerID)).toBe("pa")
        expect(String(b.providerID)).toBe("pb")
      }),
    )
  })

  it.effect("cascades to the nearest ancestor when a grandparent also nests the sub-route (#1014)", () => {
    ModelRoute.resetHealth()
    const { a, b, c, sub, parent } = subAndParent()
    const d = leaf("pd")
    const grandparent = routeAs("grandparent", [a, b, c, d], {
      nodes: [
        { selection: "ordered", weights: [1, 1, 1], children: [{ node: 1 }, { node: 2 }, { leaf: 3 }] },
        {
          routeID: "parent",
          selection: "ordered",
          weights: [1, 1, 1],
          children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }],
        },
        { routeID: "sub", selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] },
      ],
    })
    // The grandparent comes first in the catalog: catalog order must not win
    // over nesting proximity.
    return withCascadeResolver([a, b, c, d], [grandparent, sub, parent], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(sub)
        const second = yield* first.routing!.fallback()
        const third = yield* second!.routing!.fallback()
        expect(String(third?.routing?.routeID)).toBe("parent")
        expect(targetOf(third!)).toBe("pc")
        // Only once the parent is exhausted does the cascade climb to the grandparent.
        const fourth = yield* third!.routing!.fallback()
        expect(String(fourth?.routing?.routeID)).toBe("grandparent")
        expect(targetOf(fourth!)).toBe("pd")
      }),
    )
  })

  it.effect("does not cascade into a parent that cannot serve the requested variant (#1014)", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: [{ id: VariantID.make("high") }],
    })
    const b = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pb"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: [{ id: VariantID.make("high") }],
    })
    const c = leaf("pc")
    const sub = Info.make({
      ...routeAs("sub", [a, b], {
        nodes: [{ selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] }],
      }),
      variants: [{ id: VariantID.make("high") }],
    })
    // The parent route does not offer `high` (no variants advertised): entering
    // it would serve pc at its default settings, silently dropping the variant.
    const parent = routeAs("parent", [a, b, c], {
      nodes: [
        { selection: "ordered", weights: [1, 1], children: [{ node: 1 }, { leaf: 2 }] },
        { routeID: "sub", selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] },
      ],
    })
    return withCascadeResolver([a, b, c], [sub, parent], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(sub, VariantID.make("high"))
        expect(targetOf(first)).toBe("pa")
        const second = yield* first.routing!.fallback()
        expect(targetOf(second!)).toBe("pb")
        const third = yield* second!.routing!.fallback()
        expect(third).toBeUndefined()
      }),
    )
  })

  it.effect("a speculative fallback does not consume the parent route for the primary's own fallback (#1014)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const sub = routeAs("sub", [a], {
      nodes: [{ selection: "ordered", weights: [1], children: [{ leaf: 0 }] }],
    })
    const parent = routeAs("parent", [a, b, c], {
      nodes: [
        { selection: "ordered", weights: [1, 1, 1], children: [{ node: 1 }, { leaf: 1 }, { leaf: 2 }] },
        { routeID: "sub", selection: "ordered", weights: [1], children: [{ leaf: 0 }] },
      ],
    })
    return withCascadeResolver([a, b, c], [sub, parent], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(sub)
        expect(targetOf(first)).toBe("pa")
        // Hedge exploration: the primary's fallback is called speculatively and
        // lands in the parent.
        const hedge = yield* first.routing!.fallback()
        expect(String(hedge?.routing?.routeID)).toBe("parent")
        expect(targetOf(hedge!)).toBe("pb")
        // The race settles back on the primary: its own fallback must still be
        // able to enter the parent, and from there reach the parent's last leaf.
        const next = yield* first.routing!.fallback()
        expect(String(next?.routing?.routeID)).toBe("parent")
        const last = yield* next!.routing!.fallback()
        expect(targetOf(last!)).toBe("pc")
      }),
    )
  })

  it.effect("surfaces the typed load error when a parentless route's targets all fail to load (#1014)", () => {
    ModelRoute.resetHealth()
    const broken = model(Provider.aisdk("@ai-sdk/openai-compatible"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { baseURL: "https://${OPENCODE_5256_UNSET_HOST}/v1" },
    })
    const solo = routeAs("solo", [broken], {
      nodes: [{ selection: "ordered", weights: [1], children: [{ leaf: 0 }] }],
    })
    return withCascadeResolver([broken], [solo], (resolver) =>
      Effect.gen(function* () {
        const failure = yield* resolver.resolveModel(solo).pipe(Effect.flip)
        // Not RouteUnavailableError: the actionable initialization failure is
        // preserved through the cascade boundary.
        expect(failure._tag).toBe("SessionRunnerModel.UnresolvedProviderVariablesError")
      }),
    )
  })

  it.effect("leaves compatibility unchanged when the route declares no cache format", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      compatibility: { cacheFormat: "alibaba" },
    })
    const route = routed([a], { ...single })
    return withResolver([a], (resolver) =>
      Effect.gen(function* () {
        const resolved = yield* resolver.resolveModel(route)
        expect(resolved.model.capabilities).toMatchObject({ cache: { explicit: { targets: ["system", "messages"] } } })
      }),
    )
  })

  it.effect("skips a target that is over budget, cooling or skipped, and uses it as a last resort", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered, budgets: [{ requestsPerMinute: 2, softLimit: 1 }, {}] })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        ModelRoute.recordUsage(ModelRoute.ref({ providerID: "pa", model: a.id }), 0)
        ModelRoute.recordUsage(ModelRoute.ref({ providerID: "pa", model: a.id }), 0)
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
        // The fallback walks on from whichever target answered.
        ModelRoute.resetHealth()
        const first = yield* resolver.resolveModel(route)
        const next = yield* first.routing!.fallback()
        expect(targetOf(next!)).toBe("pb")
        // With every target unavailable the least-bad one still answers.
        ModelRoute.setAdjustments([{ id: "x", match: "p", action: "skip", until: Date.now() + 60_000 }])
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        ModelRoute.resetHealth()
        ModelRoute.failed(ModelRoute.ref({ providerID: "pa", model: a.id }), ModelRoute.policy(), Date.now())
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
      }),
    )
  })

  it.effect("last resort prefers a merely cooling target over a quota-benched one (code#8086)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        // pa answers quota exhaustion: the bench is the only signal it has, and it
        // is quota-dead. pb fails ordinarily and is merely cooling. Both fall out
        // of the ready set, but the last resort serves pb despite the order -
        // seating pa would spend the turn on a leg that has already answered 100%.
        ModelRoute.failed(ModelRoute.ref({ providerID: "pa", model: a.id }), ModelRoute.policy(), Date.now(), {
          quota: true,
        })
        ModelRoute.failed(ModelRoute.ref({ providerID: "pb", model: b.id }), ModelRoute.policy(), Date.now())
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
      }),
    )
  })

  it.effect("last resort still serves a quota-benched target when nothing undead remains (code#8086)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        // Every target quota-dead: the preference has nothing to prefer, and the
        // pool still cannot run out - the usable set itself answers, in order.
        ModelRoute.failed(ModelRoute.ref({ providerID: "pa", model: a.id }), ModelRoute.policy(), Date.now(), {
          quota: true,
        })
        ModelRoute.failed(ModelRoute.ref({ providerID: "pb", model: b.id }), ModelRoute.policy(), Date.now(), {
          quota: true,
        })
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
      }),
    )
  })

  it.effect("a last-resort seat carries the excluded candidate's re-admission as its recheck instant (#1806)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        // pa is quota-dead on a long bench; pb merely cooling on a shorter one.
        // Nothing is ready: the last resort seats pb (the non-full preference),
        // and the seat reports pa's bench end — the instant a retry after a
        // failed attempt on this seat should re-check, instead of spinning on
        // the short schedule into the same wall.
        ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { quota: true })
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now())
        const resolved = yield* resolver.resolveModel(route)
        expect(targetOf(resolved)).toBe("pb")
        expect(resolved.routing?.recheckAt).toBe(ModelRoute.cooldownUntil(targetA, Date.now()))
      }),
    )
  })

  it.effect("a last-resort recheck ignores an over-limit target's earlier bench end (#1806)", () => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    const route = routed([a, b, c], {
      ...ordered,
      nodes: [{ selection: "ordered", weights: [1, 1, 1], children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }] }],
      targetLimits: [{ context: 100_000 }, { context: 200_000 }, { context: 200_000 }],
    })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    const targetC = ModelRoute.ref({ providerID: "pc", model: c.id })
    return withResolver([a, b, c], (resolver) =>
      Effect.gen(function* () {
        // pa cannot serve this request at all (ceiling below it) and benches
        // almost immediately; pb is quota-dead on a long bench; pc merely
        // cooling. The last resort seats pc, and the seat's recheck is pb's
        // bench end — pa's early end must not pull the retry back to a
        // target that can never serve the request.
        ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { retryAfterMs: 1200 })
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { quota: true })
        ModelRoute.failed(targetC, ModelRoute.policy(), Date.now())
        const resolved = yield* resolver.resolveModel(route, undefined, "s-recheck-overlimit", 110_000)
        expect(targetOf(resolved)).toBe("pc")
        expect(resolved.routing?.recheckAt).toBe(ModelRoute.cooldownUntil(targetB, Date.now()))
      }),
    )
  })

  it.live("after the recheck instant a fresh resolution draws the re-admitted leaf as a ready seat (#1806)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { quota: true })
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { retryAfterMs: 1200 })
        // Nothing is ready: the last-resort seat is pb, carrying a recheck
        // instant. pb's own bench is the short one — once it passes, the
        // re-resolution a waited retry performs draws pb as an ordinary
        // ready seat (no recheck), which is the completion shape the
        // runner's recheck wait exists to reach.
        const first = yield* resolver.resolveModel(route)
        expect(targetOf(first)).toBe("pb")
        expect(first.routing?.recheckAt).toBeDefined()
        yield* Effect.sleep("1500 millis")
        const second = yield* resolver.resolveModel(route)
        expect(targetOf(second)).toBe("pb")
        expect(second.routing?.recheckAt).toBeUndefined()
      }),
    )
  })

  it.live("a new root session is redirected off a pool above rootStartMaxPct; a subsession is admitted (#566)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const now = Date.now()
        ModelRoute.observeProviderQuota(
          targetA,
          {
            planID: "plan",
            window: "five-hours",
            providerID: "pa",
            percent: 90,
            remaining: 10,
            resetAt: now + 3_600_000,
            observedAt: now,
            stale: false,
          },
          now,
        )
        // The snapshot was fed at `now`: consume both providers' feed stamps so the
        // resolution's own feed pass (TTL 60s) leaves the just-fed snapshot standing
        // instead of reconciling it against the test's empty plan store.
        ModelRoute.resetQuotaFeed()
        ModelRoute.shouldFeedQuota(now, undefined, "pa")
        ModelRoute.shouldFeedQuota(now, undefined, "pb")
        // A new root session does not start on pa at 90% (default threshold 85): redirected to pb.
        expect(targetOf(yield* resolver.resolveModel(route, undefined, "ses_root566"))).toBe("pb")
        // A subsession (it carries a parentID) is admitted to pa: it may burn the pool to 100%.
        expect(targetOf(yield* resolver.resolveModel(route, undefined, "ses_sub566", undefined, "ses_root566"))).toBe(
          "pa",
        )
        // No session claims the resolution: no start is judged, pa serves as before.
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        ModelRoute.resetQuotaFeed()
      }),
    )
  })

  it.live(
    "a new root session on the DEFAULT model is redirected off a pool above rootStartMaxPct; a subsession is admitted (#2622)",
    () => {
      ModelRoute.resetHealth()
      const a = leaf("pa")
      const b = leaf("pb")
      const route = routed([a, b], { ...ordered })
      const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
      return withResolver(
        [a, b, route],
        (resolver) =>
          Effect.gen(function* () {
            const now = Date.now()
            ModelRoute.observeProviderQuota(
              targetA,
              {
                planID: "plan",
                window: "five-hours",
                providerID: "pa",
                percent: 90,
                remaining: 10,
                resetAt: now + 3_600_000,
                observedAt: now,
                stale: false,
              },
              now,
            )
            // As in the #566 explicit-path test above: consume both providers' feed
            // stamps so the resolution's own feed pass leaves the fed snapshot standing.
            ModelRoute.resetQuotaFeed()
            ModelRoute.shouldFeedQuota(now, undefined, "pa")
            ModelRoute.shouldFeedQuota(now, undefined, "pb")
            // resolve(undefined, ...) is the runner's default-model path
            // (session/runner/model.ts). Before #2622 it carried no session context,
            // so cascade.kind was undefined and the root-start gate never judged the
            // start: a new root session would have started on pa at 90%.
            expect(targetOf((yield* resolver.resolve(undefined, undefined, "ses_root2622"))!)).toBe("pb")
            // A subsession on the default model is admitted to pa, as on the explicit path.
            expect(targetOf((yield* resolver.resolve(undefined, undefined, "ses_sub2622", "ses_root2622"))!)).toBe("pa")
            // No session claims the resolution: no start is judged, pa serves as before.
            expect(targetOf((yield* resolver.resolve(undefined))!)).toBe("pa")
            ModelRoute.resetQuotaFeed()
          }),
        undefined,
        undefined,
        route,
      )
    },
  )

  it.live("admits exactly one half-open probe when a quota window reset learned after the bench passes (#1123)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], ordered)
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        // A quota bench planted with no known reset runs on the generic ladder.
        ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { quota: true })
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
        // The provider's window reset (5h wall in the incident) is learned after the bench,
        // from the quota feed, and it passes while the bench still has most of a day to run.
        const resetAt = Date.now() + 250
        ModelRoute.observeProviderQuota(
          targetA,
          {
            planID: "plan",
            window: "five-hours",
            providerID: "pa",
            percent: 100,
            remaining: 0,
            resetAt,
            observedAt: Date.now(),
            stale: false,
          },
          Date.now(),
        )
        yield* Effect.sleep("400 millis")
        // Rollover admits pa again — as the single probe.
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        // While that probe is outstanding no second attempt is admitted to pa.
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
        // The probe succeeds: pa is fully unbenched, long before the ladder would have expired.
        ModelRoute.completed(targetA, ModelRoute.policy(), {
          firstTokenMs: 100,
          responseMs: 500,
          tokensPerSecond: 30,
        })
        expect(ModelRoute.cooldownUntil(targetA)).toBe(0)
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
      }),
    )
  })

  it.live("stamps the probe claim it spends on the resolution, and a release hands it back (#1478)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], ordered)
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        ModelRoute.failed(targetA, ModelRoute.policy(), Date.now(), { quota: true })
        const resetAt = Date.now() + 250
        ModelRoute.observeProviderQuota(
          targetA,
          {
            planID: "plan",
            window: "five-hours",
            providerID: "pa",
            percent: 100,
            remaining: 0,
            resetAt,
            observedAt: Date.now(),
            stale: false,
          },
          Date.now(),
        )
        yield* Effect.sleep("400 millis")
        const probe = yield* resolver.resolveModel(route)
        expect(targetOf(probe)).toBe("pa")
        expect(probe.routing?.probeClaim).toBeDefined()
        // An ordinary resolution spends no claim and carries none.
        const ordinary = yield* resolver.resolveModel(route)
        expect(targetOf(ordinary)).toBe("pb")
        expect(ordinary.routing?.probeClaim).toBeUndefined()
        // The owner hands the unattempted claim back: the probe is due again while the
        // bench itself is still in force, and the next resolution claims it afresh.
        const claim = probe.routing!.probeClaim!
        expect(ModelRoute.releaseBenchProbe(targetA, claim.credentialID, claim.claimedAt, claim.token)).toBe(true)
        expect(ModelRoute.probeDue(targetA, undefined)).toBe(true)
        expect(ModelRoute.cooldownUntil(targetA)).toBeGreaterThan(Date.now())
        const again = yield* resolver.resolveModel(route)
        expect(targetOf(again)).toBe("pa")
        expect(again.routing?.probeClaim?.claimedAt).toBeGreaterThanOrEqual(claim.claimedAt)
      }),
    )
  })

  it.live("an expired auth bench admits exactly one probe resolution, never ordinary candidacy (#9950)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], ordered)
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        ModelRoute.failed(targetA, ModelRoute.policy({ quotaCooldownMs: 250 }), Date.now(), { auth: true })
        yield* Effect.sleep("400 millis")
        // The bench expired into probe-pending: the resolution that picks the door is its
        // probe, and it carries the claim.
        const probe = yield* resolver.resolveModel(route)
        expect(targetOf(probe)).toBe("pa")
        expect(probe.routing?.probeClaim).toBeDefined()
        // While that probe is outstanding the door is out of ordinary candidacy: the next
        // resolution seats the sibling instead of piling onto the still-unproven door.
        const ordinary = yield* resolver.resolveModel(route)
        expect(targetOf(ordinary)).toBe("pb")
        expect(ordinary.routing?.probeClaim).toBeUndefined()
        // Handing the unattempted claim back makes the probe due again for a fresh pick.
        const claim = probe.routing!.probeClaim!
        expect(ModelRoute.releaseBenchProbe(targetA, claim.credentialID, claim.claimedAt, claim.token)).toBe(true)
        expect(ModelRoute.probeDue(targetA, undefined)).toBe(true)
        const again = yield* resolver.resolveModel(route)
        expect(targetOf(again)).toBe("pa")
        expect(again.routing?.probeClaim).toBeDefined()
      }),
    )
  })

  it.effect("releases both probe scopes when route resolution is interrupted during load", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], single)
    const target = ModelRoute.ref({ providerID: "pa", model: a.id })
    const conn = { type: "credential" as const, id: Credential.ID.make("cred-interrupted"), method: "key" as const }
    return Effect.gen(function* () {
      const loading = yield* Deferred.make<void>()
      const integration = {
        revision: () => 0,
        get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn] }),
        connection: {
          active: () => Effect.succeed(conn),
          resolve: () => Deferred.succeed(loading, undefined).pipe(Effect.andThen(Effect.never)),
        },
      }
      yield* withResolver(
        [a],
        (resolver) =>
          Effect.gen(function* () {
            const policy = ModelRoute.policy({ quotaCooldownMs: 250 })
            const failedAt = Date.now() - 1_000
            ModelRoute.failed(target, policy, failedAt, { auth: true })
            ModelRoute.failed(target, policy, failedAt, { auth: true }, conn.id)
            expect(ModelRoute.probeDue(target, undefined)).toBe(true)
            expect(ModelRoute.probeDue(target, conn.id)).toBe(true)
            const resolving = yield* resolver.resolveModel(route).pipe(Effect.forkChild({ startImmediately: true }))
            yield* Deferred.await(loading)
            expect(ModelRoute.probeInFlight(target, undefined)).toBe(true)
            expect(ModelRoute.probeInFlight(target, conn.id)).toBe(true)

            // Both scopes must be available to another session immediately, before the claim ages out.
            yield* Fiber.interrupt(resolving)
            expect([ModelRoute.probeDue(target, undefined), ModelRoute.probeDue(target, conn.id)]).toEqual([true, true])
          }),
        integration,
      )
    })
  })

  it.live("a load failure settles both probe scopes of the pick (#1486)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], { ...single })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    const cred = "cred-load"
    const conn = {
      type: "credential" as const,
      id: Credential.ID.make(cred),
      label: cred,
      method: "key" as const,
    }
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn] }),
      connection: {
        active: () => Effect.succeed(conn),
        resolve: () => Effect.fail(new Error("credential boom")),
        activate: () => Effect.void,
      },
    }
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          const policy = ModelRoute.policy()
          const now = Date.now()
          for (let index = 0; index < 8; index++) {
            ModelRoute.failed(targetA, policy, now + index, { quota: true })
            ModelRoute.failed(targetA, policy, now + index, { quota: true }, cred)
          }
          const resetAt = now + 250
          const snapshot = {
            planID: "plan",
            window: "five-hours",
            providerID: "pa",
            percent: 100,
            remaining: 0,
            resetAt,
            observedAt: now,
            stale: false,
          }
          ModelRoute.observeProviderQuota(targetA, snapshot, now)
          ModelRoute.observeCredentialQuota(targetA, cred, snapshot, now)
          yield* Effect.sleep("400 millis")
          expect(ModelRoute.probeDue(targetA, undefined)).toBe(true)
          expect(ModelRoute.probeDue(targetA, cred)).toBe(true)
          // The pick claims both scopes, then load fails on the credential.
          const error = yield* resolver.resolveModel(route).pipe(Effect.flip)
          expect(error).toBeDefined()
          // Both scopes settled: benched with no outstanding claim left behind.
          expect(ModelRoute.cooldownUntil(targetA)).toBeGreaterThan(Date.now())
          expect(ModelRoute.credentialCooldownUntil(targetA, cred)).toBeGreaterThan(Date.now())
          expect(ModelRoute.probeDue(targetA, undefined)).toBe(false)
          expect(ModelRoute.probeDue(targetA, cred)).toBe(false)
          expect(ModelRoute.activeBenches(Date.now()).some((bench) => bench.probeClaimed)).toBe(false)
        }),
      integration,
    )
  })

  it.live("lets a due half-open probe recover a quota-exhausted pool, then restores the pool exclusion (#1390)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const outside = leaf("pc")
    const route = routed([a, b, outside], {
      nodes: [
        { selection: "ordered", weights: [1, 1], children: [{ node: 1 }, { leaf: 2 }] },
        { routeID: "sub", selection: "ordered", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] },
      ],
    })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    return withResolver([a, b, outside], (resolver) =>
      Effect.gen(function* () {
        const now = Date.now()
        const resetAt = now + 250
        ModelRoute.failed(targetA, ModelRoute.policy(), now, { quota: true })
        ModelRoute.failed(targetB, ModelRoute.policy(), now, { quota: true })
        for (const [target, providerID] of [
          [targetA, "pa"],
          [targetB, "pb"],
        ] as const)
          ModelRoute.observeProviderQuota(
            target,
            {
              planID: "plan",
              window: "five-hours",
              providerID,
              percent: 100,
              remaining: 0,
              resetAt: providerID === "pa" ? resetAt : resetAt + 30_000,
              observedAt: now + 1,
              stale: false,
            },
            now + 1,
          )

        // Before pa's reset, neither bench is probe-eligible and the pool stays pulled.
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pc")
        yield* Effect.sleep("400 millis")

        // pa's reset has passed: the pool no longer counts that due probe as exhaustion,
        // so it is selected even though the other pool member remains quota-benched.
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        // Once pa's probe is claimed, its bench counts again alongside pb's not-yet-due
        // bench, restoring the hard pool exclusion while the probe is outstanding.
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pc")
      }),
    )
  })

  it.effect("passes over a target whose provider reports a spent rate-limit window", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], ordered)
    const spent = (providerID: string, model: string) =>
      ModelRoute.observeRateLimit(ModelRoute.ref({ providerID, model }), {
        at: Date.now(),
        limit: { requests: "60" },
        remaining: { requests: "0" },
        reset: { requests: "1h" },
      })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        spent("pa", a.id)
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
        // Neither is cooling, so the provider's forecast is the only reason pa was passed over.
        expect(ModelRoute.coolingDown(ModelRoute.ref({ providerID: "pa", model: a.id }))).toBe(false)
        // With every target spent, the first still answers rather than the turn failing.
        spent("pb", b.id)
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
      }),
    )
  })

  it.effect("a fixed route only fails over: skips, budgets and provider holds apply from rules up", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const spend = () => {
      ModelRoute.setAdjustments([{ id: "x", match: "pa", action: "skip", until: Date.now() + 60_000 }])
      ModelRoute.observeRateLimit(ModelRoute.ref({ providerID: "pa", model: a.id }), {
        at: Date.now(),
        limit: { requests: "60" },
        remaining: { requests: "0" },
        reset: { requests: "1h" },
      })
    }
    const fixed = routed([a, b], { ...ordered, autonomy: "fixed" })
    const rules = routed([a, b], { ...ordered, autonomy: "rules" })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        spend()
        expect(targetOf(yield* resolver.resolveModel(rules))).toBe("pb")
        expect(targetOf(yield* resolver.resolveModel(fixed))).toBe("pa")
        // A real failure still moves a fixed route along.
        ModelRoute.failed(ModelRoute.ref({ providerID: "pa", model: a.id }), ModelRoute.policy(), Date.now())
        expect(targetOf(yield* resolver.resolveModel(fixed))).toBe("pb")
      }),
    )
  })

  it.effect("a requested route variant runs each target at the variant it is remapped to", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: [{ id: VariantID.make("high") }],
    })
    const b = leaf("pb")
    // The route advertises `low` as the config plugin would: every target can produce it through a remap.
    const route = Info.make({
      ...routed([a, b], { ...ordered, targetVariants: [{ map: { low: VariantID.make("high") } }, {}] }),
      variants: [{ id: VariantID.make("low") }],
    })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const resolved = yield* resolver.resolveModel(route, VariantID.make("low"))
        expect(targetOf(resolved)).toBe("pa")
        expect(resolved.routing?.target.variant).toBe(VariantID.make("high"))
        // Without a requested variant, each target runs at its own default, which for this one is none.
        const plain = yield* resolver.resolveModel(route)
        expect(targetOf(plain)).toBe("pa")
        expect(plain.routing?.target.variant).toBeUndefined()
      }),
    )
  })

  // Oracle: the selected edge's D1 rung is the variant sent to load; node order and weights are unchanged.
  it.effect("carries D1 native rungs through the selected nested route path", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: ["low", "medium", "xhigh"].map((id) => ({ id: VariantID.make(id) })),
    })
    const b = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pb"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: ["low", "medium", "xhigh"].map((id) => ({ id: VariantID.make(id) })),
    })
    const rungs = (high: string) => ({ low: "low", medium: "medium", high })
    const route = Info.make({
      ...routed([a, b], {
        nodes: [
          { routeID: "selector", selection: "weighted", weights: [3, 1], children: [{ node: 1 }, { node: 2 }] },
          { routeID: "left", selection: "ordered", weights: [1], children: [{ leaf: 0, effort: rungs("xhigh") }] },
          { routeID: "right", selection: "ordered", weights: [1], children: [{ leaf: 1, effort: rungs("xhigh") }] },
        ],
        targetVariants: [{}, {}],
      }),
      variants: ["low", "medium", "high"].map((id) => ({ id: VariantID.make(id) })),
    })

    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        expect(ModelRoute.definition(route)?.nodes[0]?.selection).toBe("weighted")
        expect(ModelRoute.definition(route)?.nodes[0]?.weights).toEqual([3, 1])
        for (const [tier, expected] of [
          ["low", "low"],
          ["medium", "medium"],
          ["high", "xhigh"],
        ] as const) {
          const resolved = yield* resolver.resolveModel(route, VariantID.make(tier))
          expect(targetOf(resolved)).toBe("pa")
          expect(resolved.routing?.target.variant).toBe(VariantID.make(expected))
        }

        const medium = yield* resolver.resolveModel(route, VariantID.make("medium"))
        const fallback = yield* medium.routing!.fallback()
        expect(targetOf(fallback!)).toBe("pb")
        expect(fallback?.routing?.target.variant).toBe(VariantID.make("medium"))
      }),
    )
  })

  // Oracle: differing effective rungs for one shared target produce UnsupportedTierError before load.
  it.effect("fails closed when a shared leaf has conflicting D1 mappings across nested paths", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: ["low", "medium", "xhigh"].map((id) => ({ id: VariantID.make(id) })),
    })
    const route = Info.make({
      ...routed([a], {
        nodes: [
          { routeID: "selector", selection: "ordered", weights: [1, 1], children: [{ node: 1 }, { node: 2 }] },
          {
            routeID: "first",
            selection: "ordered",
            weights: [1],
            children: [{ leaf: 0, effort: { low: "low", medium: "medium", high: "xhigh" } }],
          },
          {
            routeID: "second",
            selection: "ordered",
            weights: [1],
            children: [{ leaf: 0, effort: { low: "xhigh", medium: "medium", high: "xhigh" } }],
          },
        ],
        targetVariants: [{}],
      }),
      variants: ["low", "medium", "high"].map((id) => ({ id: VariantID.make(id) })),
    })

    return withResolver([a], (resolver) =>
      Effect.gen(function* () {
        const error = yield* resolver.resolveModel(route, VariantID.make("low")).pipe(Effect.flip)
        expect(error).toBeInstanceOf(UnsupportedTierError)
        if (!(error instanceof UnsupportedTierError)) return
        expect(error.reason).toBe("conflicting-path-mappings")
        expect(error.skipped).toEqual([
          {
            door: Provider.ID.make("pa"),
            model: ID.make("test-model"),
            reason: "conflicting effective D1 mappings across nested paths",
          },
        ])
      }),
    )
  })

  it.effect("a requested route variant runs a target without a remap at the same native variant", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "sonnet",
      settings: { apiKey: "key" },
      variants: [{ id: VariantID.make("low") }, { id: VariantID.make("high") }],
    })
    const b = leaf("pb")
    // A family route (one model, its previous generation as failover) with no remaps and a default:
    // `#low` must reach the target as low, not fall back to the default.
    const route = Info.make({
      ...routed([a, b], { ...ordered, targetVariants: [{ default: VariantID.make("high") }, {}] }),
      variants: [{ id: VariantID.make("low") }, { id: VariantID.make("high") }],
    })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const low = yield* resolver.resolveModel(route, VariantID.make("low"))
        expect(targetOf(low)).toBe("pa")
        expect(low.routing?.target.variant).toBe(VariantID.make("low"))
        // Without a requested variant the target's default still applies.
        const plain = yield* resolver.resolveModel(route)
        expect(plain.routing?.target.variant).toBe(VariantID.make("high"))
      }),
    )
  })

  it.effect("a target that sits the requested level out is never used at it, not even as a last resort", () => {
    ModelRoute.resetHealth()
    const levelled = (providerID: string) =>
      model(Provider.aisdk("@ai-sdk/openai"), {
        providerID: Provider.ID.make(providerID),
        modelID: "luna",
        settings: { apiKey: "key" },
        variants: [{ id: VariantID.make("high") }, { id: VariantID.make("max") }],
      })
    const a = levelled("pa")
    const b = levelled("pb")
    const route = Info.make({
      ...routed([a, b], { ...ordered, targetVariants: [{ map: { max: false } }, {}] }),
      variants: [{ id: VariantID.make("high") }, { id: VariantID.make("max") }],
    })
    const logged: ModelRouteLog.Event[] = []
    ModelRouteLog.setSink((event) => void logged.push(event))
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const max = yield* resolver.resolveModel(route, VariantID.make("max"))
        expect(targetOf(max)).toBe("pb")
        expect(max.routing?.target.variant).toBe(VariantID.make("max"))
        // The decision says why the first target was left out.
        const decision = logged.find((event) => event.kind === "decision")
        expect(decision?.kind === "decision" ? decision.row.detail : undefined).toMatchObject({
          excluded: [{ candidate: `${a.providerID}/${a.id}`, reason: "sits-out-level" }],
        })
        // Nothing is left to fall back to at max.
        expect(yield* max.routing!.fallback()).toBeUndefined()
        // At another level, and with none, the first target answers as before.
        expect(targetOf(yield* resolver.resolveModel(route, VariantID.make("high")))).toBe("pa")
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        // With the second target cooling it is still the last resort at max; the first never is.
        ModelRoute.failed(ModelRoute.ref({ providerID: "pb", model: b.id }), ModelRoute.policy(), Date.now())
        expect(targetOf(yield* resolver.resolveModel(route, VariantID.make("max")))).toBe("pb")
        expect(targetOf(yield* resolver.resolveModel(route, VariantID.make("high")))).toBe("pa")
      }).pipe(Effect.ensuring(Effect.sync(() => ModelRouteLog.setSink(undefined)))),
    )
  })

  it.effect("a route whose every target sits the requested level out has no model for it", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      variants: [{ id: VariantID.make("max") }],
    })
    const route = Info.make({
      ...routed([a], {
        nodes: [{ selection: "ordered", weights: [1], children: [{ leaf: 0 }] }],
        targetVariants: [{ map: { max: false } }],
      }),
      variants: [{ id: VariantID.make("max") }],
    })
    return withResolver([a], (resolver) =>
      Effect.gen(function* () {
        const failure = yield* resolver.resolveModel(route, VariantID.make("max")).pipe(Effect.flip)
        expect(failure._tag).toBe("SessionRunnerModel.RouteUnavailableError")
        expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
      }),
    )
  })

  it.effect("learned adjustments take effect only on the routes whose level they were made for", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const c = leaf("pc")
    // The review skips pa from adaptive up; the prediction skips pb from predictive up.
    ModelRoute.setAdjustments([
      { id: "auto:pa", match: "pa", action: "skip", until: Date.now() + 60_000, requires: "adaptive" },
      { id: "auto-hourly:pb", match: "pb", action: "skip", until: Date.now() + 60_000, requires: "predictive" },
    ])
    const trio = {
      nodes: [{ selection: "ordered", weights: [1, 1, 1], children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }] }],
    }
    const levelled = (autonomy: ModelRouteAutonomy.Level | undefined) =>
      routed([a, b, c], { ...trio, ...(autonomy ? { autonomy } : {}) })
    return withResolver([a, b, c], (resolver) =>
      Effect.gen(function* () {
        // A rules route keeps its own order: neither learned skip is for it.
        expect(targetOf(yield* resolver.resolveModel(levelled("rules")))).toBe("pa")
        // An adaptive route takes the review's skip of pa, but not the prediction's skip of pb.
        expect(targetOf(yield* resolver.resolveModel(levelled("adaptive")))).toBe("pb")
        // A predictive route takes both, and a route with no level keeps every rule on.
        expect(targetOf(yield* resolver.resolveModel(levelled("predictive")))).toBe("pc")
        expect(targetOf(yield* resolver.resolveModel(levelled(undefined)))).toBe("pc")
      }),
    )
  })

  it.effect("skips a route target whose ceiling the request does not fit", () => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], {
      ...ordered,
      limit: { context: 120_000 },
      targetLimits: [{ context: 100_000 }, { context: 200_000 }],
    })
    const events: ModelRouteLog.Event[] = []
    ModelRouteLog.setSink((event) => {
      events.push(event)
    })
    return Effect.ensuring(
      withResolver([a, b], (resolver) =>
        Effect.gen(function* () {
          // Effective ceilings are min(route cap, leaf ceiling): 100k for pa, 120k for pb.
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s-limit-small", 50_000))).toBe("pa")
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s-limit-big", 110_000))).toBe("pb")
          // The skip is attributed to the limit specifically in the resolved-route dump.
          const decision = events.find((event) => event.kind === "decision" && event.row.chosen === "pb/test-model")
          expect(decision?.row).toMatchObject({
            candidates: ["pb/test-model"],
            detail: { excluded: [{ candidate: "pa/test-model", reason: "over-limit" }] },
          })
          // Without a request size every target stays eligible, as before.
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s-limit-plain"))).toBe("pa")
        }),
      ),
      Effect.sync(() => ModelRouteLog.setSink(undefined)),
    )
  })

  it.effect("skips over-limit D1 tier members and returns a local tier-limit error when none fit", () => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    const low = VariantID.make("low")
    const variantLeaf = (providerID: string) =>
      model(Provider.aisdk("@ai-sdk/openai"), {
        providerID: Provider.ID.make(providerID),
        modelID: "luna",
        settings: { apiKey: "key" },
        variants: [{ id: low }],
      })
    const a = variantLeaf("pa")
    const b = variantLeaf("pb")
    const cap = (total: number) => ({ input: null, output: null, cache: null, total })
    const route = (limits: readonly number[]) =>
      Info.make({
        ...routed([a, b], {
          ...ordered,
          targetVariants: [{ map: { low } }, { map: { low } }],
          targetTierLimits: limits.map((total) => ({ low: cap(total) })),
        }),
        variants: [{ id: low }],
      })

    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        expect(targetOf(yield* resolver.resolveModel(route([80, 160]), low, "s-tier-low", 100))).toBe("pb")
        const failure = yield* resolver.resolveModel(route([80, 90]), low, "s-tier-over", 100).pipe(Effect.flip)
        expect(failure).toMatchObject({
          _tag: "SessionRunnerModel.TierLimitExceededError",
          reason: "tier-limit-exceeded",
          tier: "low",
          metric: "total",
        })
        expect(targetOf(yield* resolver.resolveModel(route([80, 160]), low, "s-tier-unknown"))).toBe("pa")
      }),
    )
  })

  it.effect("does not restore an over-limit target as a last resort", () => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    const a = leaf("pa")
    const route = routed([a], { ...single, targetLimits: [{ context: 100_000 }] })
    return withResolver([a], (resolver) =>
      Effect.gen(function* () {
        // The only target's ceiling is below the request: resolution fails rather than
        // falling back to the over-limit target.
        const exit = yield* Effect.exit(resolver.resolveModel(route, undefined, "s-too-big", 110_000))
        expect(exit._tag).toBe("Failure")
        if (exit._tag === "Failure") expect(exit.cause).toBeDefined()
        // A request that fits still resolves to the target.
        expect(targetOf(yield* resolver.resolveModel(route, undefined, "s-fits", 90_000))).toBe("pa")
      }),
    )
  })

  it.effect("gives each new session its own target in round-robin mode and keeps it", () => {
    ModelRoute.resetHealth()
    ModelRoute.resetSelection()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], {
      nodes: [{ selection: "round-robin", weights: [1, 1], children: [{ leaf: 0 }, { leaf: 1 }] }],
    })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const one = targetOf(yield* resolver.resolveModel(route, undefined, "s1"))
        const two = targetOf(yield* resolver.resolveModel(route, undefined, "s2"))
        expect(new Set([one, two]).size).toBe(2)
        expect(targetOf(yield* resolver.resolveModel(route, undefined, "s1"))).toBe(one)
        expect(targetOf(yield* resolver.resolveModel(route, undefined, "s2"))).toBe(two)
      }),
    )
  })

  it.effect("credentialFallback activates the next eligible credential and re-resolves the same target (#6)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], { ...single })
    const activated: string[] = []
    let activeID = "cred-a"
    const conn = (id: string) => ({
      type: "credential" as const,
      id: Credential.ID.make(id),
      label: id,
      method: "key" as const,
    })
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn("cred-a"), conn("cred-b")] }),
      connection: {
        active: () => Effect.succeed(conn(activeID)),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
        activate: (id: Credential.ID) =>
          Effect.sync(() => {
            activated.push(String(id))
            activeID = String(id)
          }),
      },
    }
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(route)
          expect(String(resolved.routing?.credentialID)).toBe("cred-a")
          const switched = yield* resolved.routing!.credentialFallback!()
          expect(activated).toEqual(["cred-b"])
          expect(targetOf(switched!)).toBe("pa")
          expect(String(switched?.routing?.credentialID)).toBe("cred-b")
          // The chain remembers every credential it has served: cred-a stays excluded
          // even though nothing health-based blocks it, so the walk cannot cycle back
          // and forth between two credentials — it ends and route fallback runs (#1379).
          const rotated = yield* switched!.routing!.credentialFallback!()
          expect(activated).toEqual(["cred-b"])
          expect(rotated).toBeUndefined()
        }),
      integration,
    )
  })

  it.effect("credentialFallback re-derives account-scoped headers from the activated credential (#870)", () => {
    ModelRoute.resetHealth()
    const a = model(Provider.aisdk("@ai-sdk/openai"), {
      providerID: Provider.ID.make("pa"),
      modelID: "luna",
      settings: { apiKey: "key" },
      headers: { "chatgpt-account-id": "acct-a" },
    })
    const route = routed([a], { ...single })
    let activeID = "cred-a"
    const conn = (id: string) => ({
      type: "credential" as const,
      id: Credential.ID.make(id),
      label: id,
      method: "oauth" as const,
    })
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn("cred-a"), conn("cred-b")] }),
      connection: {
        active: () => Effect.succeed(conn(activeID)),
        resolve: (connection: { id: Credential.ID }) =>
          Effect.succeed(
            Credential.OAuth.make({
              type: "oauth",
              methodID: Integration.MethodID.make("chatgpt-browser"),
              access: `token-${String(connection.id)}`,
              refresh: "refresh",
              expires: Date.now() + 60_000,
              metadata: { accountID: String(connection.id) === "cred-a" ? "acct-a" : "acct-b" },
            }),
          ),
        activate: (id: Credential.ID) =>
          Effect.sync(() => {
            activeID = String(id)
          }),
      },
    }
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(route)
          expect(String(resolved.routing?.credentialID)).toBe("cred-a")
          expect(resolved.model.options?.http?.headers).toMatchObject({ "chatgpt-account-id": "acct-a" })
          const switched = yield* resolved.routing!.credentialFallback!()
          expect(String(switched?.routing?.credentialID)).toBe("cred-b")
          // The retry is built on cred-b's token AND cred-b's account header: the catalog
          // source's stale acct-a header must not survive the switch (#870).
          expect(switched!.model.options?.http?.headers).toMatchObject({ "chatgpt-account-id": "acct-b" })
        }),
      integration,
    )
  })

  it.effect("credentialFallback does not add an account header to a catalog that never carried one (#870)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], { ...single })
    let activeID = "cred-a"
    const conn = (id: string) => ({
      type: "credential" as const,
      id: Credential.ID.make(id),
      label: id,
      method: "oauth" as const,
    })
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn("cred-a"), conn("cred-b")] }),
      connection: {
        active: () => Effect.succeed(conn(activeID)),
        resolve: (connection: { id: Credential.ID }) =>
          Effect.succeed(
            Credential.OAuth.make({
              type: "oauth",
              methodID: Integration.MethodID.make("chatgpt-browser"),
              access: `token-${String(connection.id)}`,
              refresh: "refresh",
              expires: Date.now() + 60_000,
              metadata: { accountID: String(connection.id) === "cred-a" ? "acct-a" : "acct-b" },
            }),
          ),
        activate: (id: Credential.ID) =>
          Effect.sync(() => {
            activeID = String(id)
          }),
      },
    }
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(route)
          const switched = yield* resolved.routing!.credentialFallback!()
          expect(String(switched?.routing?.credentialID)).toBe("cred-b")
          // The leaf's catalog has no chatgpt-account-id (its credentials are key fixtures in
          // other tests, but the header rule is provider-agnostic): the switch must not invent
          // one from cred-b's accountID metadata.
          expect(switched!.model.options?.http?.headers).not.toHaveProperty("chatgpt-account-id")
        }),
      integration,
    )
  })

  it.effect("credentialFallback excludes the serving credential, not one another session activated (#6)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], { ...single })
    const activated: string[] = []
    let activeID = "cred-a"
    const conn = (id: string) => ({
      type: "credential" as const,
      id: Credential.ID.make(id),
      label: id,
      method: "key" as const,
    })
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn("cred-a"), conn("cred-b")] }),
      connection: {
        active: () => Effect.succeed(conn(activeID)),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
        activate: (id: Credential.ID) =>
          Effect.sync(() => {
            activated.push(String(id))
            activeID = String(id)
          }),
      },
    }
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(route)
          expect(String(resolved.routing?.credentialID)).toBe("cred-a")
          // The serving credential fails on quota and is benched; meanwhile another
          // session activates cred-b, so cred-b is the *active* credential by the time
          // this session's fallback runs.
          ModelRoute.failed(
            ModelRoute.ref({ providerID: "pa", model: a.id }),
            ModelRoute.policy(),
            Date.now(),
            { quota: true },
            "cred-a",
          )
          activeID = "cred-b"
          // The fallback must still offer cred-b: it excludes the credential that
          // served this resolution (cred-a, also credential-cooling), not the
          // currently active one.
          const switched = yield* resolved.routing!.credentialFallback!()
          expect(String(switched?.routing?.credentialID)).toBe("cred-b")
          expect(targetOf(switched!)).toBe("pa")
        }),
      integration,
    )
  })

  it.effect("serving attribution comes from the load itself, not the earlier active snapshot (#6)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], { ...single })
    const activated: string[] = []
    let activeReads = 0
    let current = "cred-b"
    const conn = (id: string) => ({
      type: "credential" as const,
      id: Credential.ID.make(id),
      label: id,
      method: "key" as const,
    })
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) => Effect.succeed({ id, connections: [conn("cred-a"), conn("cred-b")] }),
      connection: {
        // The ready filter's snapshot reads the active credential first (cred-a); a
        // concurrent session then activates cred-b, so the load itself serves on cred-b.
        active: () =>
          Effect.sync(() => {
            activeReads += 1
            return conn(activeReads === 1 ? "cred-a" : current)
          }),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
        activate: (id: Credential.ID) =>
          Effect.sync(() => {
            activated.push(String(id))
            current = String(id)
          }),
      },
    }
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(route)
          // Attribution names the credential the request was actually built with.
          expect(String(resolved.routing?.credentialID)).toBe("cred-b")
          // And the fallback excludes that serving credential, so it offers cred-a —
          // with snapshot attribution it would have excluded cred-a and retried the
          // exhausted cred-b.
          const switched = yield* resolved.routing!.credentialFallback!()
          expect(activated).toEqual(["cred-a"])
          expect(String(switched?.routing?.credentialID)).toBe("cred-a")
        }),
      integration,
    )
  })

  itWithRouteLog.effect("quota snapshots from disjoint routes are both fed within one TTL (#1339)", () =>
    withTempDir(({ path }) =>
      Effect.gen(function* () {
        ModelRoute.resetHealth()
        ModelRoute.resetQuotaFeed()
        const now = Date.now()
        const providers = ["quota-a1", "quota-a2", "quota-b1", "quota-b2"]
        const store = providers.reduce(
          (current, providerID) =>
            ModelPlan.upsertPlan(
              current,
              {
                providerID,
                label: providerID,
                coverage: "subscription",
                quotas: [{ name: "hour", unit: "requests", limit: 1, windowHours: 1 }],
                status: "active",
              },
              new Date(now).toISOString(),
            ).store,
          ModelPlan.emptyStore(),
        )
        ModelPlan.writeStore(store, path)

        const db = (yield* Database.Service).db
        yield* db
          .insert(RouteAttemptTable)
          .values(
            providers.map((providerID) => ({
              time_started: now - 1,
              time_ended: now,
              session_id: `session-${providerID}`,
              route_id: `route-${providerID}`,
              provider_id: providerID,
              model_id: "luna",
              outcome: "success",
              output_started: true,
            })),
          )
          .run()

        const route = (providers: [string, string, string], poolID: string) => {
          const leaves = providers.map(leaf)
          return routed(leaves, {
            nodes: [
              { selection: "ordered", weights: [1, 1], children: [{ node: 1 }, { leaf: 2 }] },
              {
                routeID: poolID,
                providerRoute: poolID,
                selection: "ordered",
                weights: [1, 1],
                children: [{ leaf: 0 }, { leaf: 1 }],
              },
            ],
          })
        }
        const routeA = route(["quota-a1", "quota-a2", "quota-a-fallback"], "quota-pool-a")
        const routeB = route(["quota-b1", "quota-b2", "quota-b-fallback"], "quota-pool-b")
        const definitionA = ModelRoute.definition(routeA)!
        const definitionB = ModelRoute.definition(routeB)!
        const allProviders = [...providers, "quota-a-fallback", "quota-b-fallback"]

        yield* withResolver(
          allProviders.map(leaf),
          (resolver) =>
            Effect.gen(function* () {
              // No pool verdict exists to consult (Drew, 2026-11-07): the feed's
              // effect is per provider \u2014 route A's providers are gated by their
              // own snapshots, route B's are not fed yet, and resolution lands on
              // A's individually-clear fallback leaf.
              const resolvedA = yield* resolver.resolveModel(routeA)
              expect(targetOf(resolvedA)).toBe("quota-a-fallback")
              expect(ModelRoute.providerQuotaBlocked(definitionA.targets[0])).toBeDefined()
              expect(ModelRoute.providerQuotaBlocked(definitionA.targets[1])).toBeDefined()
              expect(ModelRoute.providerQuotaBlocked(definitionB.targets[0])).toBeUndefined()
              expect(ModelRoute.providerQuotaBlocked(definitionB.targets[1])).toBeUndefined()

              const resolvedB = yield* resolver.resolveModel(routeB)
              expect(targetOf(resolvedB)).toBe("quota-b-fallback")
              expect(ModelRoute.providerQuotaBlocked(definitionB.targets[0])).toBeDefined()
              expect(ModelRoute.providerQuotaBlocked(definitionB.targets[1])).toBeDefined()
            }),
          undefined,
          path,
        )
      }).pipe(Effect.ensuring(Effect.sync(() => ModelRoute.resetHealth()))),
    ),
  )

  it.effect("the gathered plant fires in a resolution whose gate pass fed first (code#8086)", () =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      ModelRoute.resetQuotaFeed()
      // The live antigravity shape: one fresh gathered entry, the leaf's own
      // weekly window at 100% with its reset ahead. The snapshot sits where the
      // server reads it — the aggregator state dir beside the state root; the
      // suite's test home (script/test.ts) roots both under os.homedir().
      const aggregator = path.join(os.homedir(), ".local", "state", "pm-aggregator")
      const snapshotPath = path.join(aggregator, "quota-current.json")
      const previous = yield* Effect.tryPromise(() => fs.readFile(snapshotPath, "utf8")).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      try {
        yield* Effect.tryPromise(() => fs.mkdir(aggregator, { recursive: true }))
        const now = Date.now()
        const snapshot = {
          version: 1,
          generatedAt: new Date(now).toISOString(),
          source: "opencode-quota",
          providers: [
            {
              providerId: "planted-grav",
              state: "ok",
              measuredAt: new Date(now).toISOString(),
              windows: [],
              usage: {
                windows: {},
                models: {
                  "test-model": {
                    windows: {
                      weekly: { usedPercent: 100, remainingPercent: 0, resetAt: now + 3 * 86_400_000 },
                    },
                  },
                },
              },
            },
          ],
        }
        yield* Effect.tryPromise(() => fs.writeFile(snapshotPath, JSON.stringify(snapshot)))
        const a = leaf("planted-grav")
        const b = leaf("planted-fallback")
        const route = routed([a, b], { ...ordered })
        const targetA = ModelRoute.ref({ providerID: "planted-grav", model: a.id })
        yield* withResolver([a, b], (resolver) =>
          Effect.gen(function* () {
            // Nothing has attempted the walled leaf, so nothing holds it out yet.
            expect(ModelRoute.skipped(targetA)).toBe(false)
            // One resolution: the gate pass feeds first (consuming the gate's own
            // stamps), then the gathered pass must STILL be due — and plant.
            const resolved = yield* resolver.resolveModel(route)
            expect(targetOf(resolved)).toBe("planted-fallback")
            expect(ModelRoute.skipped(targetA)).toBe(true)
            expect(
              ModelRoute.activeAdjustments().some(
                (item) => item.id === "quota-model:planted-grav:test-model" && item.quotaSkipOrigin === "proactive",
              ),
            ).toBe(true)
          }),
        )
      } finally {
        yield* Effect.tryPromise(async () => {
          if (previous === undefined) await fs.rm(snapshotPath, { force: true })
          else await fs.writeFile(snapshotPath, previous)
        }).pipe(Effect.ignore)
      }
    }).pipe(Effect.ensuring(Effect.sync(() => ModelRoute.resetHealth()))),
  )

  it.effect("a known-full active credential takes its target out of the route until a good read (#6)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const conn = { type: "credential" as const, id: Credential.ID.make("cred-a"), label: "lab", method: "key" as const }
    const integration = {
      revision: () => 0,
      connection: {
        active: (id: Integration.ID) => Effect.succeed(String(id) === "pa" ? conn : undefined),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
      },
    }
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    const snapshot = (percent: number): QuotaSnapshot.Snapshot => ({
      planID: "pa-plan",
      window: "monthly",
      providerID: "pa",
      percent,
      remaining: percent >= 100 ? 0 : 50,
      resetAt: Date.now() + 3_600_000,
      observedAt: Date.now(),
      stale: false,
    })
    return withResolver(
      [a, b],
      (resolver) =>
        Effect.gen(function* () {
          expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
          ModelRoute.observeCredentialQuota(targetA, "cred-a", snapshot(100))
          expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
          ModelRoute.observeCredentialQuota(targetA, "cred-a", snapshot(40))
          expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        }),
      integration,
    )
  })

  it.effect("a known-full credential is the last resort when nothing else remains (#6)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const route = routed([a], { ...single })
    const conn = { type: "credential" as const, id: Credential.ID.make("cred-a"), label: "lab", method: "key" as const }
    const integration = {
      revision: () => 0,
      connection: {
        active: () => Effect.succeed(conn),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
      },
    }
    ModelRoute.observeCredentialQuota(ModelRoute.ref({ providerID: "pa", model: a.id }), "cred-a", {
      planID: "pa-plan",
      window: "monthly",
      providerID: "pa",
      percent: 100,
      remaining: 0,
      resetAt: Date.now() + 3_600_000,
      observedAt: Date.now(),
      stale: false,
    })
    return withResolver(
      [a],
      (resolver) =>
        Effect.gen(function* () {
          // Only target in the route: the gate yields rather than refusing the turn.
          expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
        }),
      integration,
    )
  })

  it.effect("an over-limit non-full target does not mask a known-full last resort that fits (#6)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], {
      ...ordered,
      targetLimits: [{ context: 200_000 }, { context: 100_000 }],
    })
    const conn = { type: "credential" as const, id: Credential.ID.make("cred-a"), label: "lab", method: "key" as const }
    const integration = {
      revision: () => 0,
      connection: {
        active: (id: Integration.ID) => Effect.succeed(String(id) === "pa" ? conn : undefined),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
      },
    }
    ModelRoute.observeCredentialQuota(ModelRoute.ref({ providerID: "pa", model: a.id }), "cred-a", {
      planID: "pa-plan",
      window: "monthly",
      providerID: "pa",
      percent: 100,
      remaining: 0,
      resetAt: Date.now() + 3_600_000,
      observedAt: Date.now(),
      stale: false,
    })
    return withResolver(
      [a, b],
      (resolver) =>
        Effect.gen(function* () {
          // pa's credential is known-full but pa fits the request; pb is not quota-blocked
          // but its ceiling is below the request. The last resort is pa: an over-limit
          // target is unusable, so it cannot count as the non-full alternative that
          // excludes the known-full credential.
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s-mask", 110_000))).toBe("pa")
        }),
      integration,
    )
  })

  // #1806 mechanism 3: the ready filter judged a multi-credential leaf by its single
  // active credential, so a leaf whose active credential was quota-blocked or
  // credential-cooling was excluded even when a stored sibling could serve it.
  const multiCredIntegration = (blocked: "quota" | "none") => {
    const activated: string[] = []
    let activeID = "cred-a"
    const conn = (id: string) => ({
      type: "credential" as const,
      id: Credential.ID.make(id),
      label: id,
      method: "key" as const,
    })
    const integration = {
      revision: () => 0,
      get: (id: Integration.ID) =>
        Effect.succeed({ id, connections: String(id) === "pa" ? [conn("cred-a"), conn("cred-b")] : [] }),
      connection: {
        active: (id: Integration.ID) => Effect.succeed(String(id) === "pa" ? conn(activeID) : undefined),
        resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "secret" })),
        activate: (id: Credential.ID) =>
          Effect.sync(() => {
            activated.push(String(id))
            activeID = String(id)
          }),
      },
    }
    void blocked
    return { integration, activated }
  }
  const fullSnapshot = (providerID: string): QuotaSnapshot.Snapshot => ({
    planID: `${providerID}-plan`,
    window: "monthly",
    providerID,
    percent: 100,
    remaining: 0,
    resetAt: Date.now() + 3_600_000,
    observedAt: Date.now(),
    stale: false,
  })

  it.effect("a leaf whose active credential is quota-blocked serves on a stored sibling credential (#1806)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const { integration, activated } = multiCredIntegration("quota")
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver(
      [a, b],
      (resolver) =>
        Effect.gen(function* () {
          // Served on the active credential while it is healthy.
          const first = yield* resolver.resolveModel(route)
          expect(String(first.routing?.credentialID)).toBe("cred-a")
          // The active credential becomes known-full: the leaf must not be judged
          // by it alone — the stored sibling serves, activated before the load.
          ModelRoute.observeCredentialQuota(targetA, "cred-a", fullSnapshot("pa"))
          const resolved = yield* resolver.resolveModel(route)
          expect(targetOf(resolved)).toBe("pa")
          expect(String(resolved.routing?.credentialID)).toBe("cred-b")
          expect(activated).toEqual(["cred-b"])
        }),
      integration,
    )
  })

  it.effect(
    "a leaf whose active credential is credential-cooling serves on a stored sibling credential (#1806)",
    () => {
      ModelRoute.resetHealth()
      const a = leaf("pa")
      const route = routed([a], { ...single })
      const { integration, activated } = multiCredIntegration("none")
      const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
      const now = Date.now()
      for (let index = 0; index < 8; index++)
        ModelRoute.failed(targetA, ModelRoute.policy(), now + index, { quota: true }, "cred-a")
      expect(ModelRoute.credentialCooldownUntil(targetA, "cred-a")).toBeGreaterThan(Date.now())
      return withResolver(
        [a],
        (resolver) =>
          Effect.gen(function* () {
            const resolved = yield* resolver.resolveModel(route)
            expect(targetOf(resolved)).toBe("pa")
            expect(String(resolved.routing?.credentialID)).toBe("cred-b")
            expect(activated).toEqual(["cred-b"])
          }),
        integration,
      )
    },
  )

  it.effect("a leaf is out when every stored credential that could serve it is blocked (#1806)", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const { integration, activated } = multiCredIntegration("quota")
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver(
      [a, b],
      (resolver) =>
        Effect.gen(function* () {
          expect(targetOf(yield* resolver.resolveModel(route))).toBe("pa")
          ModelRoute.observeCredentialQuota(targetA, "cred-a", fullSnapshot("pa"))
          ModelRoute.observeCredentialQuota(targetA, "cred-b", fullSnapshot("pa"))
          expect(targetOf(yield* resolver.resolveModel(route))).toBe("pb")
          expect(activated).toEqual([])
        }),
      integration,
    )
  })

  // Drew, 2026-11-14: a leg benched by a window-length stated retry-after is
  // dead for last-resort purposes, like a quota bench — the 2026-11-07
  // no-hard-exclusion doctrine (#8086) governs quota READS, not traffic
  // benches. When every candidate is benched long, the resolver refuses
  // rather than dealing a fresh session into a door that named a nine-hour
  // wait (the Go beam-free incident: ~50 attempts/15min/door, 0 successes).
  it.effect("the last resort refuses a target benched by a window-length retry-after", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(route)
        expect(targetOf(first)).toBe("pa")
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { rateLimit: true, retryAfterMs: 32_347_000 })
        expect(yield* first.routing!.fallback()).toBeUndefined()
      }),
    )
  })

  it.effect("the last resort still deals a target benched by a short retry-after", () => {
    ModelRoute.resetHealth()
    const a = leaf("pa")
    const b = leaf("pb")
    const route = routed([a, b], { ...ordered })
    const targetB = ModelRoute.ref({ providerID: "pb", model: b.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        const first = yield* resolver.resolveModel(route)
        expect(targetOf(first)).toBe("pa")
        ModelRoute.failed(targetB, ModelRoute.policy(), Date.now(), { rateLimit: true, retryAfterMs: 30_000 })
        const second = yield* first.routing!.fallback()
        expect(second).toBeDefined()
        expect(targetOf(second!)).toBe("pb")
      }),
    )
  })

  // The effort-granularity regression (Luna on openai.main: #xhigh drowned in
  // auth failures while #high served 99.9%): a bench at one effort must not
  // cool the model at another. pa is ordered first — at #high it must win
  // outright as a ready pick, which a model-wide bench would have prevented.
  it.effect("a bench at one effort leaves the same model dealing at a sibling effort", () => {
    ModelRoute.resetHealth()
    const levelled = (providerID: string) =>
      model(Provider.aisdk("@ai-sdk/openai"), {
        providerID: Provider.ID.make(providerID),
        modelID: "luna",
        settings: { apiKey: "key" },
        variants: [{ id: VariantID.make("high") }, { id: VariantID.make("xhigh") }],
      })
    const a = levelled("pa")
    const b = levelled("pb")
    const route = Info.make({
      ...routed([a, b], { ...ordered }),
      variants: [{ id: VariantID.make("high") }, { id: VariantID.make("xhigh") }],
    })
    const targetA = ModelRoute.ref({ providerID: "pa", model: a.id })
    return withResolver([a, b], (resolver) =>
      Effect.gen(function* () {
        ModelRoute.failed(
          targetA,
          ModelRoute.policy(),
          Date.now(),
          { auth: true },
          undefined,
          undefined,
          undefined,
          "xhigh",
        )
        // At the benched effort the healthy sibling serves.
        expect(targetOf(yield* resolver.resolveModel(route, VariantID.make("xhigh")))).toBe("pb")
        // At the sibling effort the first target is a ready pick again.
        expect(targetOf(yield* resolver.resolveModel(route, VariantID.make("high")))).toBe("pa")
      }),
    )
  })

  // #2671: a session pins a preferred pool member and stays on the pool.
  describe("a pinned pool member", () => {
    const pool = (selection: "ordered" | "round-robin" | "weighted") => ({
      nodes: [{ selection, weights: [1, 1, 1], children: [{ leaf: 0 }, { leaf: 1 }, { leaf: 2 }] }],
    })
    const pin = (sessionID: string, providerID: string | undefined) =>
      ModelRoute.pinTarget(
        "pool",
        sessionID,
        providerID === undefined ? undefined : ModelRoute.ref({ providerID, model: "test-model" }),
      )
    const sessions = Array.from({ length: 9 }, (_, index) => `pin-${index}`)

    for (const selection of ["ordered", "round-robin", "weighted"] as const)
      it.effect(`serves every pinned session on its member in a ${selection} pool`, () => {
        ModelRoute.resetHealth()
        ModelRoute.resetSelection()
        const leaves = [leaf("pa"), leaf("pb"), leaf("pc")]
        const route = routed(leaves, pool(selection))
        return withResolver(leaves, (resolver) =>
          Effect.gen(function* () {
            // Without a pin, nine sessions never all land on one member: ordered takes pa,
            // round-robin rotates, and a weighted draw is 1 in 3 per session.
            sessions.forEach((id, index) => pin(id, index % 2 === 0 ? "pc" : "pb"))
            for (const [index, id] of sessions.entries()) {
              const expected = index % 2 === 0 ? "pc" : "pb"
              expect(targetOf(yield* resolver.resolveModel(route, undefined, id))).toBe(expected)
              expect(targetOf(yield* resolver.resolveModel(route, undefined, id))).toBe(expected)
            }
          }),
        )
      })

    it.effect("fails over while the member is benched and returns once it is healthy", () => {
      ModelRoute.resetHealth()
      ModelRoute.resetSelection()
      const leaves = [leaf("pa"), leaf("pb"), leaf("pc")]
      const route = routed(leaves, pool("ordered"))
      const pinned = ModelRoute.ref({ providerID: "pb", model: "test-model" })
      return withResolver(leaves, (resolver) =>
        Effect.gen(function* () {
          pin("s", "pb")
          const first = yield* resolver.resolveModel(route, undefined, "s")
          expect(targetOf(first)).toBe("pb")
          // An error on the member fails over to the pool's normal order.
          const next = yield* first.routing!.fallback()
          expect(next ? targetOf(next) : undefined).toBe("pa")
          // Benched, the member is skipped; the runner records the move to pa.
          ModelRoute.failed(pinned, ModelRoute.policy(), Date.now())
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pa")
          ModelRoute.moved("pool", "s", pinned)
          ModelRoute.served("pool", "s", ModelRoute.ref({ providerID: "pa", model: "test-model" }))
          // Healthy again (the bench ends; the session's move to pa stays recorded): the pin
          // pulls the session back, past continuity on pa.
          ModelRoute.resetHealth()
          ModelRoute.moved("pool", "s", pinned)
          ModelRoute.served("pool", "s", ModelRoute.ref({ providerID: "pa", model: "test-model" }))
          expect(ModelRoute.cooldownUntil(pinned)).toBeLessThanOrEqual(Date.now())
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pb")
          // Cleared, the session selects normally again: continuity keeps it on pa.
          pin("s", undefined)
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pa")
        }),
      )
    })

    it.effect("does not lead the last resort when every member is benched", () => {
      ModelRoute.resetHealth()
      ModelRoute.resetSelection()
      const leaves = [leaf("pa"), leaf("pb"), leaf("pc")]
      const route = routed(leaves, pool("ordered"))
      return withResolver(leaves, (resolver) =>
        Effect.gen(function* () {
          for (const providerID of ["pa", "pb", "pc"])
            ModelRoute.failed(ModelRoute.ref({ providerID, model: "test-model" }), ModelRoute.policy(), Date.now())
          // Nothing is healthy, so the pin is not honoured: the last resort keeps its normal order.
          pin("s", "pc")
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pa")
        }),
      )
    })

    it.effect("ignores a pin on a member that left the pool", () => {
      ModelRoute.resetHealth()
      ModelRoute.resetSelection()
      const leaves = [leaf("pa"), leaf("pb")]
      const route = routed(leaves, ordered)
      return withResolver(leaves, (resolver) =>
        Effect.gen(function* () {
          pin("s", "gone")
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pa")
        }),
      )
    })

    it.effect("ignores a pin on a member the user avoids", () => {
      ModelRoute.resetHealth()
      ModelRoute.resetSelection()
      const leaves = [leaf("pa"), leaf("pb")]
      const route = routed(leaves, ordered)
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "route-pin-"))
          ModelRouteOverrides.setFilePath(path.join(dir, "route-overrides.json"))
          const now = Date.now()
          ModelRouteOverrides.add(
            {
              id: "avoid-pb",
              action: "avoid",
              providers: ["pb"],
              models: [],
              routes: [],
              fixed: true,
              until: now + 60_000,
              text: "",
              source: "user",
              createdAt: now,
            },
            now,
          )
          return dir
        }),
        () =>
          withResolver(leaves, (resolver) =>
            Effect.gen(function* () {
              pin("s", "pb")
              expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pa")
            }),
          ),
        (dir) =>
          Effect.sync(() => {
            ModelRouteOverrides.setFilePath(undefined)
            fsSync.rmSync(dir, { recursive: true, force: true })
          }),
      )
    })

    it.effect("leaves other sessions on the same pool to normal selection", () => {
      ModelRoute.resetHealth()
      ModelRoute.resetSelection()
      const leaves = [leaf("pa"), leaf("pb"), leaf("pc")]
      const route = routed(leaves, pool("round-robin"))
      return withResolver(leaves, (resolver) =>
        Effect.gen(function* () {
          const others = ["o1", "o2", "o3"]
          const alone: string[] = []
          for (const id of others) alone.push(targetOf(yield* resolver.resolveModel(route, undefined, id)))
          ModelRoute.resetSelection()
          pin("s", "pc")
          expect(targetOf(yield* resolver.resolveModel(route, undefined, "s"))).toBe("pc")
          const beside: string[] = []
          for (const id of others) beside.push(targetOf(yield* resolver.resolveModel(route, undefined, id)))
          expect(beside).toEqual(alone)
          expect(new Set(alone).size).toBe(3)
        }),
      )
    })
  })
})
