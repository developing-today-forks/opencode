import { define } from "@opencode/plugin/effect/plugin"
import { Clock, Deferred, Effect, Exit, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { ServerResponse } from "node:http"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { OauthCallbackPage } from "../../oauth/page.js"
import { collectBoundedResponseBody } from "../../tool/http-body.js"
import { MAX_EXPIRES_IN_SECONDS } from "./expires.js"
import { OauthRedirect } from "../../oauth/redirect.js"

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
            const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
            const challenge = Buffer.from(
              yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
            ).toString("base64url")
            const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
            // `response` is the browser's pending callback request; a pasted redirect has none.
            const callback = yield* Deferred.make<{ code: string; response?: ServerResponse }, Error>()
            const { createServer } = yield* Effect.promise(() => import("node:http"))
            const { EventEmitter } = yield* Effect.promise(() => import("node:events"))
            const server = createServer((request, response) => {
              const url = new URL(request.url ?? "/", "http://127.0.0.1")
              if (request.method !== "GET" || url.pathname !== "/callback") {
                response.writeHead(404).end()
                return
              }
              const error = callbackError(url.searchParams, state)
              if (error) {
                response
                  .writeHead(400, { "Content-Type": "text/html" })
                  .end(OauthCallbackPage.error(error, { provider: "Poe" }))
                Deferred.doneUnsafe(callback, Exit.fail(new Error(error)))
                return
              }
              if (!Deferred.doneUnsafe(callback, Exit.succeed({ code: url.searchParams.get("code") ?? "", response })))
                response.writeHead(409).end("OAuth callback already received")
            })
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                server.close()
                server.closeAllConnections()
              }),
            )
            yield* Effect.tryPromise(() => EventEmitter.once(server.listen(0, "127.0.0.1"), "listening"))
            const address = server.address()
            if (!address || typeof address === "string")
              return yield* Effect.fail(new Error("Missing OAuth callback port"))
            const redirect = `http://127.0.0.1:${address.port}/callback`
            return {
              mode: "auto" as const,
              url: `${issuer}/oauth/authorize?${new URLSearchParams({
                response_type: "code",
                client_id: clientID,
                redirect_uri: redirect,
                scope: "apikey:create",
                code_challenge: challenge,
                code_challenge_method: "S256",
                state,
              }).toString()}`,
              instructions: "Complete authorization in your browser. This window will close automatically.",
              callback: Effect.gen(function* () {
                const request = yield* Deferred.await(callback)
                const respond = (error?: string) =>
                  Effect.sync(() =>
                    request.response
                      ?.writeHead(error ? 400 : 200, { "Content-Type": "text/html" })
                      .end(
                        error
                          ? OauthCallbackPage.error(error, { provider: "Poe" })
                          : OauthCallbackPage.success({ provider: "Poe" }),
                      ),
                  )
                return yield* exchangeCode(http, { code: request.code, redirect, verifier }).pipe(
                  Effect.tap(() => respond()),
                  Effect.tapError((error) => respond(error.message)),
                  // Bun's server.closeAllConnections() leaves an unanswered callback response pending.
                  Effect.onInterrupt(() => Effect.sync(() => request.response?.destroy())),
                )
              }),
              // Not `OauthRedirect.submit`: a pasted redirect also has to pass Poe's issuer check.
              submit: (pasted: string) =>
                OauthRedirect.pasted(pasted, state).pipe(
                  Effect.flatMap((result) => {
                    const error = callbackError(result.params, state)
                    return error
                      ? Deferred.fail(callback, new Error(error))
                      : Deferred.succeed(callback, { code: result.params.get("code") ?? "" })
                  }),
                  Effect.asVoid,
                ),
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
