import { define } from "@opencode/plugin/effect/plugin"
import { Clock, Effect, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { OauthLoopback } from "../../oauth/loopback.js"
import { collectBoundedResponseBody } from "../../tool/http-body.js"
import { MAX_EXPIRES_IN_SECONDS } from "./expires.js"

const integrationID = Integration.ID.make("poe")
const methodID = Integration.MethodID.make("browser")
const clientID = "client_728290227fc048cc9262091a1ea197ea"
const issuer = "https://poe.com"
/** Cap on OAuth token/error response bodies (#1029): a token response is a few hundred bytes;
 * the issuer must not stream unbounded data into login. Mirrors the #1026 bound the
 * native-fetch providers apply via readBoundedResponseText. */
export const oauthMaxResponseBytes = 64 * 1024
const maxExpiry = 8_640_000_000_000_000
const Token = Schema.Struct({
  api_key: Schema.Trim.check(Schema.isNonEmpty(), Schema.isPattern(/^\S+$/)),
  api_key_expires_in: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
})
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.optional(Schema.String), error_description: Schema.optional(Schema.String) }),
  ),
)

export const PoePlugin = define({
  id: "opencode.provider.poe",
  effect: Effect.fn(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    yield* ctx.integration.transform((editor) => {
      editor.method.update({
        integrationID,
        method: { id: methodID, type: "oauth", label: "Login with Poe (browser)" },
        // Poe-issued API keys remain usable until expiry, then require another login.
        refresh: (value) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              value.expires > now
                ? Effect.succeed(value)
                : Effect.fail(new Error("Poe API key expired. Log in with Poe again.")),
            ),
          ),
        authorize: () =>
          Effect.gen(function* () {
            const flow = yield* OauthLoopback.codeFlow({
              provider: "Poe",
              error: callbackError,
              cancelled,
            })
            return {
              mode: "auto" as const,
              url: `${issuer}/oauth/authorize?${new URLSearchParams({
                response_type: "code",
                client_id: clientID,
                redirect_uri: flow.redirect,
                scope: "apikey:create",
                code_challenge: flow.challenge,
                code_challenge_method: "S256",
                state: flow.state,
              }).toString()}`,
              instructions: "Complete authorization in your browser. This window will close automatically.",
              callback: flow.callback((received) =>
                exchangeCode(http, { code: received.code, redirect: flow.redirect, verifier: flow.verifier }),
              ),
              submit: flow.submit,
            }
          }),
      })
    })
  }),
})

function callbackError(params: URLSearchParams, state: string) {
  if (params.get("state") !== state) return "Invalid OAuth state"
  // Poe's client pins this issuer but does not require iss; its documented callbacks may omit it.
  if (params.has("iss") && params.get("iss") !== issuer) return "Invalid OAuth issuer"
  if (params.has("error")) {
    const detail = params.get("error_description") || params.get("error") || "Authorization denied"
    return detail.includes(state) ? "Poe authorization failed" : detail
  }
  return params.get("code")?.trim() ? undefined : "Missing authorization code"
}

// Only a redirect that passes callbackError's state and issuer checks shows the cancelled page.
function cancelled(params: URLSearchParams, state: string) {
  return (
    params.get("state") === state &&
    (!params.has("iss") || params.get("iss") === issuer) &&
    params.get("error") === "access_denied"
  )
}

function exchangeCode(http: HttpClient.HttpClient, input: { code: string; redirect: string; verifier: string }) {
  return Effect.gen(function* () {
    const response = yield* http
      .execute(
        HttpClientRequest.post("https://api.poe.com/token").pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: "authorization_code",
            client_id: clientID,
            code: input.code,
            redirect_uri: input.redirect,
            code_verifier: input.verifier,
          }),
        ),
      )
      .pipe(Effect.mapError(() => new Error("Poe token exchange request failed")))
    if (response.status < 200 || response.status >= 300) {
      // Bounded read (#1029): collect the error body under the cap first, then decode the
      // bounded bytes; an over-cap body reads as empty and the status carries the failure.
      const text = yield* Effect.scoped(
        collectBoundedResponseBody(
          response,
          oauthMaxResponseBytes,
          () => new Error(`Poe token error response exceeded ${oauthMaxResponseBytes} bytes`),
        ),
      ).pipe(
        Effect.map((body) => body.toString("utf8")),
        Effect.orElseSucceed(() => ""),
      )
      const error = Option.getOrUndefined(decodeError(text))
      const detail = error?.error_description || error?.error
      return yield* Effect.fail(
        new Error(
          detail && ![input.code, input.verifier].some((secret) => detail.includes(secret))
            ? `Poe token exchange failed: ${detail}`
            : `Poe token exchange failed (${response.status})`,
        ),
      )
    }
    // Bounded read (#1029): collect the token body under the cap first, then decode the
    // bounded bytes instead of schemaBodyJson on the raw response.
    const raw = yield* Effect.scoped(
      collectBoundedResponseBody(
        response,
        oauthMaxResponseBytes,
        () => new Error(`Poe token response exceeded ${oauthMaxResponseBytes} bytes`),
      ),
    )
    const token = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Token))(raw.toString("utf8")).pipe(
      Effect.mapError(() => new Error("Invalid Poe token response")),
    )
    // An implausibly long lifetime (the classic millisecond-scale value) would store a
    // fabricated expiry the consumer trusts for weeks (#892): clamp it to the shared sane
    // bound from #879 instead of the JS Date maximum. An absent value keeps Poe's
    // never-expires semantics.
    const expires =
      token.api_key_expires_in == null
        ? maxExpiry
        : (yield* Clock.currentTimeMillis) + Math.min(token.api_key_expires_in, MAX_EXPIRES_IN_SECONDS) * 1000
    if (!Number.isSafeInteger(expires) || expires > maxExpiry)
      return yield* Effect.fail(new Error("Invalid Poe API key expiry"))
    return Credential.OAuth.make({ type: "oauth", methodID, access: token.api_key, refresh: "", expires })
  })
}
