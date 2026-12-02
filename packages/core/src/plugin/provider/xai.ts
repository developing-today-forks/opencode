import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { define } from "@opencode/plugin/effect/plugin"
import { Clock, Effect, Option, Schema } from "effect"
import { App } from "../../app.js"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { Provider } from "../../provider.js"
import { readBoundedResponseText } from "../../tool/http-body.js"
import { deviceLifetimeSeconds, expiresInSeconds } from "./expires.js"

const clientID = "b1a00492-073a-47ea-816f-4c329264a828"
const issuer = "https://auth.x.ai/oauth2"
const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code"
const scope = "openid profile email offline_access grok-cli:access api:access"
const pollingSafetyMargin = 3000
const browserMethodID = Integration.MethodID.make("browser")
const deviceMethodID = Integration.MethodID.make("device")
const providerID = Provider.ID.make("xai")

/**
 * Size cap for OAuth token/device/discovery response bodies. These are
 * small JSON structs (a few KB in practice); 64 KiB is generous headroom
 * while keeping a misbehaving or malicious issuer/enterprise host from
 * buffering an unbounded body into memory during auth/startup (#1026).
 */
export const oauthMaxResponseBytes = 64 * 1024

const readOAuthText = (response: Response) =>
  Effect.tryPromise({
    try: () => readBoundedResponseText(response, oauthMaxResponseBytes, () => new Error(`OAuth response exceeded ${oauthMaxResponseBytes} bytes`)),
    catch: (cause) => cause,
  })

const Token = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
})
type Token = typeof Token.Type

const Device = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  interval: Schema.optional(Schema.Number),
})

const DeviceError = Schema.Struct({
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
})
const decodeDeviceError = Schema.decodeUnknownOption(Schema.fromJsonString(DeviceError))

const device = (app: App.Info) =>
  ({
    integrationID: Integration.ID.make("xai"),
    method: {
      id: deviceMethodID,
      type: "oauth",
      label: "SuperGrok Subscription",
    },
    authorize: () =>
      request(
        `${issuer}/device/code`,
        {
          method: "POST",
          headers: headers(app),
          body: new URLSearchParams({ client_id: clientID, scope, referrer: "opencode" }).toString(),
        },
        Device,
      ).pipe(
        Effect.flatMap((value) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((created) => {
              const lifetime = deviceLifetimeSeconds(value.expires_in, 0)
              return {
                mode: "auto" as const,
                url: value.verification_uri_complete ?? value.verification_uri,
                instructions: `Open ${value.verification_uri} on any device and enter code: ${value.user_code}`,
                ...(lifetime ? { expiresAt: created + lifetime * 1000 } : {}),
                callback: poll(value, app).pipe(Effect.flatMap((tokens) => credential(deviceMethodID, tokens))),
              }
            }),
          ),
        ),
      ),
    refresh: (value) => refresh(deviceMethodID, value, app),
    revoke: (value) => revoke(value, app),
  }) satisfies IntegrationOAuthMethodRegistration

export const XAIPlugin = define({
  id: "opencode.provider.xai",
  effect: Effect.fn(function* (ctx) {
    const credentials = yield* Credential.Service
    yield* Effect.forEach(
      yield* credentials.list(Integration.ID.make("xai")),
      (credential) => {
        if (credential.value.type !== "oauth" || credential.value.methodID !== browserMethodID) return Effect.void
        return credentials.update(credential.id, {
          value: Credential.OAuth.make({ ...credential.value, methodID: deviceMethodID }),
        })
      },
      { discard: true },
    )

    yield* ctx.integration.transform((editor) => {
      editor.update("xai", (integration) => {
        integration.name = "xAI"
      })
      editor.method.update(device(ctx.app))
      editor.method.update({ integrationID: "xai", method: { type: "key", label: "Manually enter API Key" } })
    })
    yield* ctx.provider.transform((providers) => {
      if (!providers.get(providerID)) return
      providers.update(providerID, (provider) => {
        provider.settings = Provider.mergeOverlay(provider.settings, {
          transport: provider.settings?.transport ?? "websocket",
        })
      })
    })
  }),
})

function refresh(methodID: Integration.MethodID, value: Credential.OAuth, app: App.Info) {
  return request(
    `${issuer}/token`,
    {
      method: "POST",
      headers: headers(app),
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: value.refresh,
        client_id: clientID,
      }).toString(),
    },
    Token,
  ).pipe(Effect.flatMap((tokens) => credential(methodID, tokens, value.refresh, value.metadata)))
}

/** Initial poll interval for the device flow, in milliseconds. The
 * server-supplied `interval` was only floored (#941): positiveSeconds
 * validates positivity only, so a large or unit-confused value made the
 * first sleep overshoot the device deadline — checked only between sleeps
 * — by up to the whole interval. The result is clamped to [1s, 60s], the
 * Copilot bound from #915; slow_down growth (+5s) composes from the
 * clamped value. */
export const deviceIntervalMs = (value: unknown): number =>
  Math.min(Math.max(positiveSeconds(value, 5) * 1000, 1000), 60_000)

/** The poll deadline for a device attempt, in epoch milliseconds (#900). The
 * server-supplied lifetime is clamped to {@link MAX_DEVICE_LIFETIME_SECONDS}
 * so a millisecond-confused value cannot poll the token endpoint for days; an
 * absent or non-positive value takes the 300-second fallback. */
export const deviceDeadline = (started: number, value: unknown) =>
  started + deviceLifetimeSeconds(value, 300) * 1000

export function revoke(value: Credential.OAuth, app: App.Info, url = `${issuer}/revoke`) {
  return send(url, {
    method: "POST",
    headers: headers(app),
    body: new URLSearchParams({
      token: value.refresh,
      token_type_hint: "refresh_token",
      client_id: clientID,
    }).toString(),
  }).pipe(
    Effect.flatMap((response) =>
      response.ok ? Effect.void : Effect.fail(new Error(`xAI revocation failed (${response.status})`)),
    ),
    // Removal waits on this, so give up quickly; an unrevoked token just expires unused.
    Effect.timeout("5 seconds"),
  )
}

function poll(device: typeof Device.Type, app: App.Info): Effect.Effect<Token, unknown> {
  return Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const expires = deviceDeadline(started, device.expires_in)
    const loop = (interval: number): Effect.Effect<Token, unknown> =>
      Effect.gen(function* () {
        if ((yield* Clock.currentTimeMillis) >= expires) {
          return yield* Effect.fail(new Error("xAI device authorization timed out"))
        }
        const response = yield* send(`${issuer}/token`, {
          method: "POST",
          headers: headers(app),
          body: new URLSearchParams({
            grant_type: deviceGrant,
            client_id: clientID,
            device_code: device.device_code,
          }).toString(),
        })
        if (response.ok) return yield* decode(response, Token)
        const error = yield* readOAuthText(response).pipe(
          Effect.map((body) => Option.getOrUndefined(decodeDeviceError(body))),
          // An over-cap error body must surface the size-limit error itself,
          // not be swallowed into the generic exchange failure below.
          Effect.catch((cause) =>
            cause instanceof Error && cause.message.includes("OAuth response exceeded")
              ? Effect.fail(cause)
              : Effect.succeed(undefined),
          ),
        )
        if (error?.error === "authorization_pending") {
          return yield* Effect.sleep(interval + pollingSafetyMargin).pipe(Effect.andThen(loop(interval)))
        }
        if (error?.error === "slow_down") {
          const next = interval + 5000
          return yield* Effect.sleep(next + pollingSafetyMargin).pipe(Effect.andThen(loop(next)))
        }
        if (error?.error === "access_denied" || error?.error === "authorization_denied") {
          return yield* Effect.fail(new Error("xAI device authorization was denied"))
        }
        if (error?.error === "expired_token") {
          return yield* Effect.fail(new Error("xAI device code expired - please re-run login"))
        }
        const detail = error?.error_description ?? error?.error
        return yield* Effect.fail(
          new Error(`xAI device token exchange failed (${response.status})${detail ? `: ${detail}` : ""}`),
        )
      })
    return yield* loop(deviceIntervalMs(device.interval))
  })
}

function request<S extends Schema.Decoder<unknown>>(url: string, init: RequestInit, schema: S) {
  return send(url, init).pipe(
    Effect.flatMap((response) => {
      if (response.ok) return decode(response, schema)
      return readOAuthText(response).pipe(
        Effect.flatMap((detail) =>
          Effect.fail(new Error(`xAI request failed (${response.status})${detail ? `: ${detail}` : ""}`)),
        ),
      )
    }),
  )
}

function send(url: string, init: RequestInit) {
  return Effect.tryPromise({
    try: (signal) => fetch(url, { ...init, signal }),
    catch: (cause) => cause,
  })
}

export function decode<S extends Schema.Decoder<unknown>>(response: Response, schema: S) {
  return readOAuthText(response).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
        // A malformed or wrong-shape 200 body is an unreadable response, not a
        // defect: surface it on the failure channel like every other branch.
        Effect.mapError(() => new Error("xAI request returned an unreadable response body")),
        Effect.catchDefect(() => Effect.fail(new Error("xAI request returned an unreadable response body"))),
      ),
    ),
  )
}

function credential(
  methodID: Integration.MethodID,
  tokens: Token,
  currentRefresh?: string,
  metadata?: Readonly<Record<string, unknown>>,
) {
  const refresh = tokens.refresh_token ?? currentRefresh
  if (!refresh) return Effect.fail(new Error("xAI token response is missing refresh_token"))
  return Effect.succeed(
    Credential.OAuth.make({
      type: "oauth",
      methodID,
      refresh,
      access: tokens.access_token,
      expires: tokenExpiration(tokens),
      metadata,
    }),
  )
}

function tokenExpiration(tokens: Token) {
  if (tokens.expires_in) return Date.now() + expiresInSeconds(tokens.expires_in, 3600) * 1000
  const payload = tokens.access_token.split(".")[1]
  if (!payload) return Date.now() + 3600 * 1000
  const claims = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({ exp: Schema.optional(Schema.Number) })),
  )(Buffer.from(payload, "base64url").toString())
  const expiration = Option.getOrUndefined(claims)?.exp
  return expiration ? expiration * 1000 : Date.now() + 3600 * 1000
}

function headers(app: App.Info) {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": App.useragent(app),
  }
}

function positiveSeconds(value: unknown, fallback: number) {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback
}
