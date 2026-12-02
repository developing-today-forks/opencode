<<<<<<< HEAD
import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Schema } from "effect"
||||||| 1564bd56ea
import { describe, expect } from "bun:test"
import { Effect } from "effect"
=======
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { App } from "@opencode/core/app"
>>>>>>> anomaly/dev
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
<<<<<<< HEAD
import { MAX_DEVICE_LIFETIME_SECONDS } from "@opencode/core/plugin/provider/expires"
import { decode, deviceDeadline, deviceIntervalMs, XAIPlugin } from "@opencode/core/plugin/provider/xai"
||||||| 1564bd56ea
import { XAIPlugin } from "@opencode/core/plugin/provider/xai"
=======
import { revoke, XAIPlugin } from "@opencode/core/plugin/provider/xai"
>>>>>>> anomaly/dev
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* XAIPlugin.effect(host)
})

describe("XAIPlugin", () => {
  it.effect("registers device OAuth and API key methods", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      const integrations = yield* Integration.Service
      const integration = yield* integrations.get(Integration.ID.make("xai"))
      expect(integration?.name).toBe("xAI")
      expect(integration?.methods).toEqual([
        {
          id: Integration.MethodID.make("device"),
          type: "oauth",
          label: "SuperGrok Subscription",
        },
        { type: "key", label: "Manually enter API Key" },
      ])
    }),
  )

  it.effect("migrates browser OAuth credentials to the device method", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const original = yield* credentials.create({
        integrationID: Integration.ID.make("xai"),
        label: "personal",
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("browser"),
          access: "access",
          refresh: "refresh",
          expires: 123,
          metadata: { account: "account" },
        }),
      })

      yield* addPlugin()

      expect(yield* credentials.get(original.id)).toEqual({
        ...original,
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "access",
          refresh: "refresh",
          expires: 123,
          metadata: { account: "account" },
        }),
      })
    }),
  )

  it.live("revokes the refresh token on sign-out", () =>
    Effect.gen(function* () {
      const requests = new Array<{ method: string; type: string | null; form: Record<string, string> }>()
      const statuses = [200, 400]
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            fetch: async (request) => {
              requests.push({
                method: request.method,
                type: request.headers.get("content-type"),
                form: Object.fromEntries(new URLSearchParams(await request.text())),
              })
              return new Response(null, { status: statuses.shift() })
            },
          }),
        ),
        (server) => Effect.sync(() => server.stop()),
      )
      const url = `http://localhost:${server.port}/oauth2/revoke`
      const value = Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make("device"),
        access: "access",
        refresh: "refresh-token",
        expires: 1,
      })

      yield* revoke(value, App.make(), url)
      expect(requests).toEqual([
        {
          method: "POST",
          type: "application/x-www-form-urlencoded",
          form: {
            token: "refresh-token",
            token_type_hint: "refresh_token",
            client_id: "b1a00492-073a-47ea-816f-4c329264a828",
          },
        },
      ])

      expect(yield* Effect.flip(revoke(value, App.make(), url))).toBeInstanceOf(Error)
    }),
  )

  it.effect("enables xAI Responses WebSockets", () =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service
      const models = yield* Model.Service
      const providerID = Provider.ID.make("xai")
      yield* providers.transform((editor) => {
        editor.update(providerID, (provider) => {
          provider.package = "@opencode/ai/providers/xai"
          provider.activation = "enabled"
        })
        editor.models.update(providerID, Model.ID.make("grok-4.6"), () => {})
      })

      yield* addPlugin()

      const provider = yield* providers.get(providerID)
      const model = yield* models.get(providerID, Model.ID.make("grok-4.6"))
      expect(provider?.settings?.transport).toBe("websocket")
      expect(model?.settings?.transport).toBeUndefined()
    }),
  )
})

describe("xAI OAuth decode (#2881)", () => {
  const TokenShape = Schema.Struct({ access_token: Schema.String })

  // Oracle: the failure channel. A malformed 200 body must arrive as a typed
  // failure carrying the unreadable-response error; a defect (die) in the
  // cause means the throw escaped through Effect.map again.
  const expectTypedFailure = async (body: string) => {
    const exit = await Effect.runPromise(Effect.exit(decode(new Response(body), TokenShape)))
    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit)) return
    expect(Cause.hasDies(exit.cause)).toBe(false)
    const reason = exit.cause.reasons.find(Cause.isFailReason)
    expect(reason).toBeDefined()
    const error = reason?.error
    expect(error).toBeInstanceOf(Error)
    expect(error instanceof Error ? error.message : undefined).toBe("xAI request returned an unreadable response body")
  }

  test("a non-JSON 200 body fails typed instead of dying", async () => {
    await expectTypedFailure("<html>captive portal</html>")
  })

  test("a wrong-shape JSON 200 body fails typed instead of dying", async () => {
    await expectTypedFailure(JSON.stringify({ access_token: 42 }))
  })

  test("a well-formed 200 body still decodes", async () => {
    const exit = await Effect.runPromise(Effect.exit(decode(new Response(JSON.stringify({ access_token: "tok" })), TokenShape)))
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) expect(exit.value).toEqual({ access_token: "tok" })
  })
})

describe("xAI device poll deadline (#900)", () => {
  test("an oversized device expires_in is clamped to the 10-minute attempt lifetime", () => {
    // 600000 is 10 minutes in milliseconds; unclamped it would poll for
    // ~6.9 days.
    expect(deviceDeadline(1_000, 600_000)).toBe(1_000 + MAX_DEVICE_LIFETIME_SECONDS * 1000)
    expect(deviceDeadline(0, MAX_DEVICE_LIFETIME_SECONDS + 1)).toBe(MAX_DEVICE_LIFETIME_SECONDS * 1000)
  })

  test("bounds the initial device poll interval and falls back on unusable values (#941)", () => {
    expect(deviceIntervalMs(5)).toBe(5000)
    expect(deviceIntervalMs(10)).toBe(10_000)
    expect(deviceIntervalMs(1)).toBe(1000)
    // Sub-second values are floored to 1 second instead of flooding the
    // token endpoint.
    expect(deviceIntervalMs(0.5)).toBe(1000)
    // An oversized or unit-confused interval is clamped to the 60-second
    // ceiling instead of overshooting the device deadline.
    expect(deviceIntervalMs(600)).toBe(60_000)
    expect(deviceIntervalMs(999_999)).toBe(60_000)
    // Zero, negative, non-finite, and absent values take the 5-second
    // fallback instead of busy-polling or never polling.
    for (const value of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, undefined])
      expect(deviceIntervalMs(value)).toBe(5000)
  })

  test("valid lifetimes pass through and absent or non-positive values take the 300-second default", () => {
    expect(deviceDeadline(0, 60)).toBe(60_000)
    expect(deviceDeadline(0, undefined)).toBe(300_000)
    expect(deviceDeadline(0, 0)).toBe(300_000)
    expect(deviceDeadline(0, -30)).toBe(300_000)
  })
})
