export * as McpOAuth from "./oauth.js"

import {
  auth,
  LATEST_PROTOCOL_VERSION,
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  IssuerMismatchError,
  OAuthError,
  OAuthErrorCode,
  parseErrorResponse,
  refreshAuthorization,
  resourceUrlFromServerUrl,
  UnauthorizedError,
  type AuthProvider,
  type FetchLike,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client"
import { OAuthMetadataSchema, OpenIdProviderDiscoveryMetadataSchema } from "@modelcontextprotocol/core"
import { Cause, Clock, Data, Deferred, Duration, Effect, Exit, Option, Result, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Credential } from "../credential.js"
import type { Identity } from "../identity.js"
import { OauthLoopback } from "../oauth/loopback.js"
import { toError } from "./errors.js"
import { OauthCallbackPage } from "../oauth/page.js"
import { OauthRedirect } from "../oauth/redirect.js"
import type { Integration } from "../integration.js"
import { ErrorSummary } from "../util/error-summary.js"
import { serverSeconds } from "../util/number.js"
import { readBoundedResponseText, readExcerptResponseText } from "../tool/http-body.js"

/**
 * Timeout in milliseconds for fetching configured OAuth authorization server metadata.
 * Sized in line with sibling provider fetches to prevent silent endpoints from hanging connect/authorize.
 */
export const CONFIGURED_DISCOVERY_TIMEOUT_MS = 5_000

/**
 * Maximum response body size in bytes for configured OAuth authorization server metadata.
 * RFC 8414 authorization server and OpenID Connect discovery metadata documents are typically
 * a few kilobytes; 64 KiB allows ample headroom while bounding memory usage against malicious endpoints.
 */
export const CONFIGURED_DISCOVERY_MAX_BYTES = 64 * 1024

/**
 * Maximum response body size in bytes for an OAuth token-endpoint error body read for logging.
 * Error documents are small JSON objects; the cap matches CONFIGURED_DISCOVERY_MAX_BYTES so a
 * malicious or broken endpoint cannot make the client buffer an unbounded rejection body (#1049).
 */
export const ERROR_RESPONSE_MAX_BYTES = 64 * 1024

/**
 * Parses an OAuth error response for logging, reading the body through the excerpt
 * reader: at most ERROR_RESPONSE_MAX_BYTES are read, an over-cap body truncates (its
 * JSON then fails to parse) and an unreadable body yields undefined ("no parsed
 * error") instead of buffering unbounded (#1049). Excerpt semantics are load-bearing
 * here, not just a bound: the caller hands over a clone whose original the SDK still
 * has to read, and the excerpt reader never awaits cancellation of the tee'd clone —
 * the bounded reader's awaited cancel can pend until the original branch is consumed,
 * deadlocking exactly the oversized rejections this guards.
 */
export const parseErrorBody = async (response: Response) => {
  try {
    const text = await readExcerptResponseText(response, ERROR_RESPONSE_MAX_BYTES)
    // Fail closed at the cap: an excerpt that filled the cap may be truncated
    // mid-document (or carry a near-cap description into the log), so it counts as
    // over-cap — "no parsed error" — exactly as the bounded reader's refusal did.
    if (new TextEncoder().encode(text).byteLength >= ERROR_RESPONSE_MAX_BYTES) return undefined
    return await parseErrorResponse(text)
  } catch {
    return undefined
  }
}
import { McpTarget } from "./target.js"

/** Client ID Metadata Document: servers that support CIMD accept this URL as the client_id without registration. */
export const CLIENT_METADATA_URL = "https://opencode.ai/oauth/opencode/client.json"

// The authorization server refused the refresh token or the client: only a new login helps. `client` says it refused
// the client itself, so the next login must not reuse it.
class RefreshRejected extends Data.TaggedError("McpOAuth.RefreshRejected")<{
  readonly message: string
  readonly client?: boolean
}> {}

const clientRejections = new Set<string>([OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient])

// Discovery named another authorization server than the one that issued the credential. Its tokens are not sent
// there; the credential stays for its own server, and a new login is needed meanwhile.
class IssuerChanged extends Data.TaggedError("McpOAuth.IssuerChanged")<{ readonly message: string }> {}

// Like other MCP clients: refreshing this close to expiry leaves short-lived tokens alone until they are due.
const REFRESH_AHEAD = Duration.seconds(30)

const rejections = new Set<string>([
  OAuthErrorCode.InvalidGrant,
  OAuthErrorCode.InvalidClient,
  OAuthErrorCode.UnauthorizedClient,
])

export const loggedFetch = ({
  target,
  ...fields
}: {
  readonly server: string
  readonly directory?: string
  readonly target?: McpTarget.Remote
}) =>
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context())
    const fetch = yield* FetchHttpClient.Fetch
    const configured = target?.config.headers
    // Bun's idle deadline is off because a tool call can stay silent for minutes; the MCP execution timeout still
    // applies. Requests use `FetchHttpClient.Fetch`, which an embedder can replace, rather than the global fetch.
    // OAuth requests to the server's own origin carry its configured headers, which a gateway in front of it
    // (Cloudflare Access) may require; other origins never receive them.
    const send: FetchLike = (url, init) => {
      if (!configured || (url instanceof URL ? url : URL.parse(url))?.origin !== target?.url.origin)
        return fetch(url, { ...init, timeout: false } as BunFetchRequestInit)
      const headers = new Headers(configured)
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
      return fetch(url, { ...init, headers, timeout: false } as BunFetchRequestInit)
    }
    const annotations = (url: string | URL, init: RequestInit | undefined, operation?: "refresh" | "exchange") => ({
      ...fields,
      requestID: crypto.randomUUID(),
      origin: url instanceof URL ? url.origin : URL.parse(url)?.origin,
      method: init?.method ?? "GET",
      ...(operation ? { operation } : {}),
    })
    const logFailure = (error: unknown, started: number, init: RequestInit | undefined) => {
      if (init?.signal?.aborted) return Effect.logDebug("mcp http request aborted")
      return Effect.logWarning("mcp http request failed", {
        errors: ErrorSummary.from(error),
        durationMs: Date.now() - started,
      })
    }
    const request: FetchLike = (url, init) => {
      const grant = init?.body instanceof URLSearchParams ? init.body.get("grant_type") : undefined
      const operation = grant === "refresh_token" ? "refresh" : grant === "authorization_code" ? "exchange" : undefined
      const started = Date.now()
      if (!operation) {
        return Promise.resolve()
          .then(() => send(url, init))
          .then(
            async (response) => {
              if (response.status === 401 || response.status === 403) {
                await run(
                  Effect.logWarning("mcp http authentication rejected", {
                    status: response.status,
                    durationMs: Date.now() - started,
                  }).pipe(Effect.annotateLogs(annotations(url, init))),
                )
              }
              return response
            },
            async (error: unknown) => {
              await run(logFailure(error, started, init).pipe(Effect.annotateLogs(annotations(url, init))))
              throw error
            },
          )
      }
      return run(
        Effect.gen(function* () {
          yield* Effect.logInfo("mcp oauth request started")
          const response = yield* Effect.tryPromise({ try: () => send(url, init), catch: (error) => error })
          const result = { status: response.status, durationMs: Date.now() - started }
          if (!response.ok) {
            const error = yield* Effect.tryPromise(() =>
              // SAFETY: the SDK FetchLike response and the bounded reader's Response are the
              // same runtime fetch Response; only their type packages differ (undici-types
              // vs the Bun lib types), and the reader uses only headers/body/text.
              parseErrorBody(response.clone() as Response),
            ).pipe(Effect.orElseSucceed(() => undefined))
            yield* Effect.logWarning("mcp oauth request rejected", {
              ...result,
              error: error?.code,
              message: error?.message,
            })
            return response
          }
          yield* Effect.logInfo("mcp oauth request succeeded", result)
          return response
        }).pipe(
          Effect.onError((cause) => logFailure(Cause.squash(cause), started, init)),
          Effect.annotateLogs(annotations(url, init, operation)),
        ),
      )
    }
    return request
  })

// A configured authorization server document stands in for RFC 9728 discovery: the SDK reuses this
// state instead of probing the resource server, whose well-known path may not exist.
const configuredDiscovery = async (input: {
  readonly target: McpTarget.Remote
  readonly fetchFn: FetchLike
  readonly timeoutMs?: number
  readonly maxBytes?: number
}): Promise<OAuthDiscoveryState | undefined> => {
  const url = input.target.metadata
  if (!url) return undefined
  const origin = url.origin
  const timeoutMs = input.timeoutMs ?? CONFIGURED_DISCOVERY_TIMEOUT_MS
  const maxBytes = input.maxBytes ?? CONFIGURED_DISCOVERY_MAX_BYTES
  const signal = AbortSignal.timeout(timeoutMs)
  const onTimeout = (error: unknown) => {
    if (signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")))
      throw new Error(`Timeout trying to load OAuth authorization server metadata from ${origin}`, { cause: error })
    throw error
  }
  const response = await input.fetchFn(url, { headers: { accept: "application/json" }, signal }).catch(onTimeout)
  if (!response.ok)
    throw new Error(`HTTP ${response.status} trying to load OAuth authorization server metadata from ${origin}`)
  const text = await readBoundedResponseText(
    response,
    maxBytes,
    () =>
      new Error(
        `Response body exceeded ${maxBytes} bytes trying to load OAuth authorization server metadata from ${origin}`,
      ),
  ).catch(onTimeout)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `Could not parse OAuth authorization server metadata from ${origin}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const parsed = OAuthMetadataSchema.safeParse(body)
  const fallback = parsed.success ? undefined : OpenIdProviderDiscoveryMetadataSchema.safeParse(body)
  const metadata = parsed.data ?? fallback?.data
  if (!metadata) {
    const error = fallback && !fallback.success ? fallback.error : undefined
    throw new Error(
      `Could not parse OAuth authorization server metadata from ${origin}: ${error ? error.message : "metadata did not match a known schema"}`,
      error ? { cause: error } : undefined,
    )
  }
  return {
    authorizationServerUrl: metadata.issuer,
    authorizationServerMetadata: metadata,
    resourceMetadata: { resource: resourceUrlFromServerUrl(input.target.url).toString() },
  }
}

// Entra's multi-tenant authorities (common, organizations) name the literal `{tenantid}` template as the
// issuer, which the SDK's check rejects. Forgive the tenant segment on the same origin and nothing else.
const tenantTemplate = (expected: string, received: string) => {
  const url = URL.parse(expected)
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return false
  if (url.username || url.password || url.search || url.hash) return false
  const segments = url.pathname.split("/")
  return Boolean(segments[1]) && received === url.origin + ["", "{tenantid}", ...segments.slice(2)].join("/")
}

// RFC 8414 §3.3 compares the issuer with the URL its metadata was discovered at. The SDK forgives only the trailing slash
// URL parsing adds to that URL, not one the authorization server adds to its issuer (JumpCloud), nor Entra's template.
const forgivableIssuer = (error: unknown): error is IssuerMismatchError =>
  error instanceof IssuerMismatchError &&
  error.kind === "metadata" &&
  error.received !== undefined &&
  error.expected !== undefined &&
  (error.expected.replace(/\/$/, "") === error.received.replace(/\/$/, "") ||
    tenantTemplate(error.expected, error.received))

// Without validation any issuer passes, so the retry holds it to the one the failed check reported.
const discover = (serverUrl: URL, options: { readonly resourceMetadataUrl?: URL; readonly fetchFn: FetchLike }) =>
  discoverOAuthServerInfo(serverUrl, options).catch(async (error: unknown) => {
    if (!forgivableIssuer(error)) throw error
    const info = await discoverOAuthServerInfo(serverUrl, { ...options, skipIssuerMetadataValidation: true })
    if (info.authorizationServerMetadata?.issuer !== error.received) throw error
    return info
  })

/** Authorization server metadata (RFC 8414 or OpenID Connect discovery) for an issuer URL. */
export const discoverMetadata = (authorizationServer: string, fetchFn: FetchLike) =>
  discoverAuthorizationServerMetadata(authorizationServer, { fetchFn }).catch(async (error: unknown) => {
    if (!forgivableIssuer(error)) throw error
    const metadata = await discoverAuthorizationServerMetadata(authorizationServer, {
      fetchFn,
      skipIssuerValidation: true,
    })
    if (metadata?.issuer !== error.received) throw error
    return metadata
  })

interface Store {
  readonly tokens: () => Promise<StoredOAuthTokens | undefined>
  readonly saveTokens: (tokens: StoredOAuthTokens) => Promise<void>
  readonly clientInformation: () => Promise<StoredOAuthClientInformation | undefined>
  readonly saveClientInformation: (info: StoredOAuthClientInformation) => Promise<void>
  readonly codeVerifier: () => Promise<string | undefined>
  readonly saveCodeVerifier: (verifier: string) => Promise<void>
}

interface Options {
  readonly target: McpTarget.Remote
  readonly store: Store
  readonly redirect: {
    readonly url: () => string
    readonly registered: string[]
    readonly state: string
    readonly open: (url: URL) => void | Promise<void>
  }
  readonly clientMetadataUrl?: string
  readonly discovery: OAuthDiscoveryState
}

const provider = (options: Options): OAuthClientProvider => {
  const oauth = options.target.config.oauth || undefined
  const client = oauth?.client_id ? { client_id: oauth.client_id, client_secret: oauth.client_secret } : undefined
  const redirect = options.redirect
  let discovery = options.discovery
  return {
    get redirectUrl() {
      return redirect.url()
    },
    discoveryState: async () => discovery,
    saveDiscoveryState: (state) => {
      discovery = state
    },
    validateResourceURL: async (_serverUrl, resource) => selectResource(options.target, resource),
    ...(options.clientMetadataUrl ? { clientMetadataUrl: options.clientMetadataUrl } : {}),
    state: () => redirect.state,
    clientMetadata: {
      redirect_uris: redirect.registered,
      client_name: "opencode",
      client_uri: "https://opencode.ai",
      logo_uri: "https://opencode.ai/web-app-manifest-512x512.png",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: client?.client_secret ? "client_secret_post" : "none",
      ...(oauth?.scope ? { scope: oauth.scope } : {}),
    },
    clientInformation: async () => client ?? (await options.store.clientInformation()),
    saveClientInformation: (info) => options.store.saveClientInformation(info),
    tokens: () => options.store.tokens(),
    saveTokens: (tokens) => options.store.saveTokens(tokens),
    redirectToAuthorization: (url) => {
      if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error(
          `MCP server "${options.target.config.url}" returned a ${url.protocol} authorization URL; only http and https are supported`,
        )
      // Google issues a refresh token only when asked with its own access_type, not the offline_access scope.
      if (url.hostname === "accounts.google.com" && !url.searchParams.has("access_type"))
        url.searchParams.set("access_type", "offline")
      return redirect.open(url)
    },
    saveCodeVerifier: (verifier) => options.store.saveCodeVerifier(verifier),
    codeVerifier: async () => {
      const verifier = await options.store.codeVerifier()
      if (!verifier) throw new Error("Missing PKCE code verifier for MCP OAuth flow")
      return verifier
    },
  }
}

// The SDK sends no RFC 8707 resource when the server publishes no resource metadata; some
// authorization servers require one, so fall back to the configured URL.
const selectResource = (target: McpTarget.Remote, resource: string | undefined) => {
  const identity = new URL(target.url)
  identity.hash = ""
  if (!resource) return identity
  if (!checkResourceAllowed({ requestedResource: identity, configuredResource: resource }))
    throw new Error(`Protected resource ${resource} does not cover ${identity}`)
  return McpTarget.withoutDialParams(new URL(resource), identity)
}

const memoryStore = (): Store => {
  let tokens: StoredOAuthTokens | undefined
  let client: StoredOAuthClientInformation | undefined
  let verifier: string | undefined
  return {
    tokens: async () => tokens,
    saveTokens: async (value) => {
      tokens = value
    },
    clientInformation: async () => client,
    saveClientInformation: async (value) => {
      client = value
    },
    codeVerifier: async () => verifier,
    saveCodeVerifier: async (value) => {
      verifier = value
    },
  }
}

// Where the login found its authorization server and which resource it named, so a refresh need not discover them.
const Discovery = Schema.Struct({ authorizationServer: Schema.String, resource: Schema.String })

// The client the login registered or was given. Fields beyond these are kept for the SDK, which reads more of them.
const Client = Schema.StructWithRest(
  Schema.Struct({
    client_id: Schema.String,
    client_secret: Schema.optional(Schema.String),
    redirect_uris: Schema.optional(Schema.Array(Schema.String)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

// A field that is corrupt or was stored by an older version reads as absent, and the others still apply.
const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optional(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)))

/** What a login stores with its credential, as far as a refresh or the next login reads it. */
const Metadata = Schema.Struct({
  scope: lenient(Schema.String),
  issuer: lenient(Schema.String),
  discovery: lenient(Discovery),
  client: lenient(Client),
})
const decodeMetadata = Schema.decodeUnknownOption(Metadata)
const metadataOf = (credential: Credential.OAuth): typeof Metadata.Type =>
  Option.getOrElse(decodeMetadata(credential.metadata ?? {}), () => ({}))

export const clientFromCredential = (credential: Credential.OAuth) => metadataOf(credential).client

// A client the authorization server rejected is forgotten, so the next login registers a new one.
const withoutClient = (credential: Credential.OAuth): Credential.OAuth => {
  const { client: _, ...metadata } = credential.metadata ?? {}
  return { ...credential, metadata }
}

// A client without registered redirect URIs (a client ID metadata document) is not tied to one port.
const coversRedirects = (client: typeof Client.Type, registered: ReadonlyArray<string>) =>
  client.redirect_uris === undefined || registered.every((uri) => client.redirect_uris?.includes(uri))

const registeredPort = (client: typeof Client.Type | undefined, path: string) => {
  const uri = (client?.redirect_uris ?? [])
    .flatMap((value) => URL.parse(value) ?? [])
    .find((url) => url.hostname === "127.0.0.1" && url.pathname === path && url.port)
  return uri ? Number(uri.port) : undefined
}

export const toCredential = (input: {
  readonly methodID: Integration.MethodID
  readonly serverUrl: string
  readonly tokens: StoredOAuthTokens
  readonly client: StoredOAuthClientInformation | undefined
  readonly discovery: typeof Discovery.Type | undefined
  /** The scope requested, kept when the token response leaves `scope` out (RFC 6749 §5.1: then it was granted). */
  readonly scope?: string
  readonly now: number
}) => {
  // Server-supplied `expires_in` seconds, validated before it becomes a stored
  // expiry (#885, #994): a non-finite or non-positive value must not fabricate a
  // past expiry, so it collapses to 0 (the SDK's non-expiring sentinel); a
  // millisecond-confused value beyond 30 days (e.g. 7_200_000 for a 2h token,
  // an ~83-day stored expiry) is CLAMPED to 30 days, never to the fallback -
  // the fallback here is 0, which would make the credential non-expiring.
  const expiresIn = serverSeconds(input.tokens.expires_in, {
    fallback: 0,
    max: 30 * 24 * 60 * 60,
    oversized: "clamp",
  })
  return Credential.OAuth.make({
    type: "oauth",
    methodID: input.methodID,
    access: input.tokens.access_token,
    refresh: input.tokens.refresh_token ?? "",
    // 0 means the server gave no lifetime, so the token is only refreshed after a 401.
    expires: expiresIn ? input.now + expiresIn * 1000 : 0,
    metadata: {
      serverUrl: input.serverUrl,
      tokenType: input.tokens.token_type,
      ...((input.tokens.scope ?? input.scope) ? { scope: input.tokens.scope ?? input.scope } : {}),
      ...(input.tokens.issuer ? { issuer: input.tokens.issuer } : {}),
      ...(input.discovery ? { discovery: input.discovery } : {}),
      ...(input.client ? { client: input.client } : {}),
    },
  })
}

/**
 * Bearer tokens for one credential the caller already selected, or none. It never looks up the active credential
 * itself: it reads and refreshes only the selected row, and one made without a credential stays anonymous. A
 * connection never starts a login, so a token the server refuses and cannot be refreshed ends in needs_auth.
 */
export const connectProvider = Effect.fnUntraced(function* (input: {
  readonly server: string
  readonly target: McpTarget.Remote
  readonly credential: Credential.Info | undefined
}): Effect.fn.Return<AuthProvider, never, Credential.Service> {
  const found = input.credential
  // Without onUnauthorized the transport answers a 401 with UnauthorizedError.
  if (found?.value.type !== "oauth") return { token: async () => undefined }
  const id = found.id
  const credentials = yield* Credential.Service
  const fetchFn = yield* loggedFetch({ server: input.server, target: input.target })
  const run = Effect.runPromiseWith(yield* Effect.context())
  const read = credentials.get(id).pipe(Effect.map((row) => (row?.value.type === "oauth" ? row.value : undefined)))
  // Only a refresh after a 401 signs out: one ahead of expiry that is rejected still sends the current token. Signing
  // out invalidates the credential in place rather than removing it, which would select another saved account.
  const refresh = (
    stale: (current: Credential.OAuth, now: number) => boolean,
    options: { readonly signOut: boolean; readonly resourceMetadataUrl?: URL },
  ) =>
    credentials.refresh(id, {
      stale,
      refresh: (current) =>
        exchange({ target: input.target, fetchFn, current, resourceMetadataUrl: options.resourceMetadataUrl }).pipe(
          Effect.catch((error) =>
            options.signOut && error instanceof RefreshRejected
              ? Effect.logWarning("mcp oauth credential invalidated", { credentialID: id, reason: error.message }).pipe(
                  Effect.as(
                    error.client ? withoutClient(Credential.invalidated(current)) : Credential.invalidated(current),
                  ),
                )
              : Effect.fail(error),
          ),
        ),
    })
  const due = (current: Credential.OAuth, now: number) => Credential.expiring(current, now, REFRESH_AHEAD)
  const refused = () => new UnauthorizedError(`MCP server "${input.target.config.url}" requires user authorization`)
  // The token last sent. A 401 refreshes only while the row still holds it: another connection or process may
  // have refreshed it already.
  let presented: string | undefined
  // A refresh token rejected ahead of expiry is not sent again until a 401 decides.
  let spent: string | undefined
  return {
    token: () =>
      run(
        Effect.gen(function* () {
          const current = yield* read
          // Refreshing ahead needs the discovery the login saved. If it fails, the current token goes out and a
          // 401 decides.
          const ahead =
            current?.refresh &&
            current.refresh !== spent &&
            metadataOf(current).discovery &&
            due(current, yield* Clock.currentTimeMillis)
          const value = ahead
            ? yield* refresh(due, { signOut: false }).pipe(
                Effect.tapError((error) =>
                  error instanceof RefreshRejected
                    ? Effect.sync(() => {
                        spent = current.refresh
                      })
                    : Effect.void,
                ),
                Effect.orElseSucceed(() => current),
              )
            : current
          // An invalidated credential sends no token, so the server's 401 ends in needs_auth.
          presented = value?.access || undefined
          return presented
        }),
      ),
    onUnauthorized: (context) =>
      run(
        Effect.gen(function* () {
          const rejected = presented
          if (!(yield* read)?.refresh) return yield* Effect.fail(refused())
          const value = yield* refresh((current) => current.access === rejected, {
            signOut: true,
            resourceMetadataUrl: extractWWWAuthenticateParams(context.response).resourceMetadataUrl,
          }).pipe(
            Effect.catch((error) =>
              error instanceof RefreshRejected || error instanceof IssuerChanged
                ? Effect.fail(refused())
                : // Not a lost login: keep the credential and fail this attempt so the next one tries again. An OAuth
                  // error names only its code: its description can quote the server's whole response.
                  Effect.fail(
                    new OAuthError(
                      OAuthErrorCode.TemporarilyUnavailable,
                      `Could not refresh the OAuth token: ${
                        error instanceof OAuthError
                          ? error.code
                          : error instanceof Error
                            ? error.message
                            : String(error)
                      }`,
                    ),
                  ),
            ),
          )
          if (!value?.access) return yield* Effect.fail(refused())
        }),
      ),
  }
})

/**
 * Bearer tokens from an identity, for a server that names one instead of its own OAuth. Every request asks the
 * identity for its current token. Without one the server ends in needs_auth with the identity's sign-in message.
 */
export const identityProvider = Effect.fnUntraced(function* (input: {
  readonly server: string
  readonly identity: string
  readonly identities: Identity.Interface
}): Effect.fn.Return<AuthProvider> {
  const run = Effect.runPromiseWith(yield* Effect.context())
  const refused = (error: Identity.Error) =>
    error._tag === "Identity.SignInRequired" ? new UnauthorizedError(error.message) : new Error(error.message)
  return {
    token: () =>
      run(Effect.result(input.identities.token(input.identity))).then((result) => {
        if (Result.isFailure(result)) throw refused(result.failure)
        return result.success
      }),
    onUnauthorized: () =>
      run(input.identities.get(input.identity)).then((identity) => {
        const name = identity?.name ?? input.identity
        throw new UnauthorizedError(
          `MCP server "${input.server}" refused the ${name} token. Sign in to ${name} again in /connect.`,
        )
      }),
  }
})

const decodeMisnamedError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.optional(Schema.Unknown),
      code: Schema.String,
      description: Schema.optional(Schema.String),
    }),
  ),
)

// Refreshes with the discovery the login saved, or discovers as the login did and saves the result.
const exchange = (input: {
  readonly target: McpTarget.Remote
  readonly fetchFn: FetchLike
  readonly current: Credential.OAuth
  readonly resourceMetadataUrl: URL | undefined
}) =>
  Effect.tryPromise({
    try: async (signal) => {
      const fetchFn: FetchLike = async (url, init) => {
        const response = await input.fetchFn(url, { ...init, signal })
        // A failing token endpoint says nothing about the login; report its status, not its body.
        if (init?.method === "POST" && (response.status === 429 || response.status >= 500))
          throw new Error(`HTTP ${response.status}`)
        if (init?.method !== "POST" || response.ok) return response
        // Some servers (awork) name the OAuth error in `code` instead of `error`. The SDK reads only `error`, so a
        // revoked refresh token would look like a server error and never sign out.
        // SAFETY: same runtime fetch Response; see loggedFetch.
        const misnamed = decodeMisnamedError(
          await readExcerptResponseText(response.clone() as Response, ERROR_RESPONSE_MAX_BYTES),
        )
        if (Option.isNone(misnamed) || misnamed.value.error !== undefined) return response
        return Response.json(
          { error: misnamed.value.code, error_description: misnamed.value.description },
          { status: response.status },
        )
      }
      const oauth = input.target.config.oauth || undefined
      const metadata = metadataOf(input.current)
      const client = oauth?.client_id
        ? { client_id: oauth.client_id, client_secret: oauth.client_secret }
        : metadata.client
      if (!client) throw new RefreshRejected({ message: "no OAuth client information" })
      const saved = metadata.discovery
      const configured = await configuredDiscovery({ target: input.target, fetchFn })
      const server =
        configured ??
        (saved
          ? {
              authorizationServerUrl: saved.authorizationServer,
              authorizationServerMetadata: await discoverMetadata(saved.authorizationServer, fetchFn),
              resourceMetadata: undefined,
            }
          : await discover(input.target.url, { resourceMetadataUrl: input.resourceMetadataUrl, fetchFn }))
      const found = server.authorizationServerMetadata?.issuer ?? server.authorizationServerUrl
      const issuer = metadata.issuer
      if (issuer !== undefined && found.replace(/\/$/, "") !== issuer.replace(/\/$/, ""))
        throw new IssuerChanged({ message: `issued by ${issuer}, but discovery names ${found}` })
      const resource = saved?.resource ?? selectResource(input.target, server.resourceMetadata?.resource).toString()
      const scope = metadata.scope ?? oauth?.scope
      const refresh = (scope: string | undefined) =>
        refreshAuthorization(server.authorizationServerUrl, {
          metadata: server.authorizationServerMetadata,
          clientInformation: client,
          refreshToken: input.current.refresh,
          scope,
          resource,
          fetchFn,
        })
      // Some authorization servers (Microsoft Entra ID) refuse a refresh that names no scope, and others (Samokat) one
      // that names any.
      const tokens = await refresh(scope).catch((error: unknown) =>
        scope !== undefined && error instanceof OAuthError && error.code === OAuthErrorCode.InvalidScope
          ? refresh(undefined)
          : Promise.reject(error),
      )
      return {
        methodID: input.current.methodID,
        serverUrl: input.target.config.url,
        tokens: {
          refresh_token: input.current.refresh,
          ...tokens,
          issuer: found,
        },
        client: metadata.client,
        scope,
        // A configured metadata URL is read on every refresh, so changing it applies at once.
        discovery: configured ? undefined : { authorizationServer: server.authorizationServerUrl, resource },
      }
    },
    catch: (error) =>
      error instanceof RefreshRejected || error instanceof IssuerChanged
        ? error
        : error instanceof OAuthError && rejections.has(error.code)
          ? new RefreshRejected({ message: error.message, client: clientRejections.has(error.code) })
          : error,
  }).pipe(Effect.flatMap((fields) => Effect.map(Clock.currentTimeMillis, (now) => toCredential({ ...fields, now }))))

export const authorize = (input: {
  readonly name: string
  readonly target: McpTarget.Remote
  readonly integrationID: Integration.ID
  readonly methodID: Integration.MethodID
}) =>
  Effect.gen(function* () {
    const fields = { server: input.name, methodID: input.methodID, oauthAttemptID: crypto.randomUUID() }
    const context = yield* Effect.context()
    const run = Effect.runPromiseWith(context)
    const runFork = Effect.runForkWith(context)
    const credentials = yield* Credential.Service
    const fetchFn = yield* loggedFetch({ server: input.name, target: input.target }).pipe(Effect.annotateLogs(fields))
    yield* Effect.logInfo("mcp oauth authorization started", fields)
    const oauth = input.target.config.oauth || undefined
    const store = memoryStore()
    const previous = (yield* credentials.list(input.integrationID)).at(-1)?.value
    const registeredClient = previous?.type === "oauth" ? clientFromCredential(previous) : undefined
    const code = yield* Deferred.make<
      { code: string; iss: string | undefined; host?: string; response?: ServerResponse },
      Error
    >()
    const redirect = input.target.redirect
    const redirectPath = redirect?.pathname ?? "/callback"
    const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")

    const handler = (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname !== redirectPath) {
        response.writeHead(404).end("Not found")
        return
      }
      const fail = (reason: string, failure: string) => {
        runFork(Effect.logWarning("mcp oauth callback rejected", { ...fields, reason: failure }))
        Deferred.doneUnsafe(code, Exit.fail(new Error(reason)))
        response
          .writeHead(400, { "Content-Type": "text/html" })
          .end(
            failure === "authorization_error" &&
              url.searchParams.get("state") === state &&
              url.searchParams.get("error") === "access_denied"
              ? OauthCallbackPage.cancelled({ provider: input.name })
              : OauthCallbackPage.error(reason, { provider: input.name }),
          )
      }
      const returned = url.searchParams.get("state")
      const value = url.searchParams.get("code")
      // Browsers can reach the callback without any OAuth parameters (preflights, prefetches, reloads). Only a
      // redirect from the authorization server may end the login, so keep waiting for it.
      if (returned === null && !value) {
        response
          .writeHead(400, { "Content-Type": "text/html" })
          .end(OauthCallbackPage.error("Missing authorization code", { provider: input.name }))
        return
      }
      // A callback that does not carry this sign-in's state is answered but never ends the login (#2306).
      if (returned !== state) {
        runFork(Effect.logWarning("mcp oauth callback rejected", { ...fields, reason: "state_mismatch" }))
        response
          .writeHead(400, { "Content-Type": "text/html" })
          .end(OauthCallbackPage.error("OAuth state mismatch", { provider: input.name }))
        return
      }
      const error = url.searchParams.get("error_description") || url.searchParams.get("error")
      if (error) return fail(error, "authorization_error")
      if (!value) return fail("Missing authorization code", "missing_code")
      // The page waits for the token exchange so the browser never reports success for a rejected code.
      if (
        !Deferred.doneUnsafe(
          code,
          Exit.succeed({
            code: value,
            iss: url.searchParams.get("iss") ?? undefined,
            host: request.headers.host,
            response,
          }),
        )
      )
        response.writeHead(409).end("OAuth callback already received")
    }

    // callback_port, else the port pinned by redirect_uri, else the port the earlier login's client was registered
    // with, else ephemeral; a mismatch strands the browser.
    const redirectPort = Number(redirect?.port) || undefined
    const pinned = oauth?.callback_port ?? redirectPort
    const reusable = pinned === undefined ? registeredPort(registeredClient, redirectPath) : undefined
    // A reused port another process holds now falls back to an ephemeral one and a new registration.
    const { port } = yield* OauthLoopback.listenLoopback({
      port: pinned ?? reusable ?? 0,
      fallbackPort: pinned === undefined && reusable !== undefined ? 0 : undefined,
      handler,
    })

    // The server's 401 names where its resource metadata lives and which scopes it wants; without it
    // discovery can only guess the well-known path, which not every server layout answers.
    const challenge = yield* Effect.tryPromise((signal) =>
      fetchFn(input.target.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "opencode" } },
        }),
        signal,
      }),
    ).pipe(
      Effect.map((response) => extractWWWAuthenticateParams(response)),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ resourceMetadataUrl: undefined, scope: undefined })),
    )
    const resourceMetadataUrl = challenge.resourceMetadataUrl
    // CIMD needs the server to advertise it and accept public clients, and our published document only
    // lists the loopback redirect; a configured client_id always wins.
    const discovery = yield* Effect.tryPromise({
      try: async () =>
        (await configuredDiscovery({ target: input.target, fetchFn })) ??
        discover(input.target.url, { resourceMetadataUrl, fetchFn }),
      catch: toError,
    })
    const cimd =
      !oauth?.client_id &&
      !oauth?.redirect_uri &&
      discovery.authorizationServerMetadata?.client_id_metadata_document_supported === true &&
      (discovery.authorizationServerMetadata.token_endpoint_auth_methods_supported?.includes("none") ?? false)
    yield* Effect.logInfo("mcp oauth client registration selected", {
      ...fields,
      registration: oauth?.client_id ? "static" : cimd ? "cimd" : "dcr",
    })

    // Some authorization servers (Clerk) rewrite a 127.0.0.1 redirect to localhost before sending the browser back,
    // and issue the code for the rewritten URI. Both are registered, and the token exchange repeats the one used.
    const loopback = (host: string) => `http://${host}:${port}${redirectPath}`
    const registered = oauth?.redirect_uri ? [oauth.redirect_uri] : [loopback("127.0.0.1"), loopback("localhost")]
    // Reuse the client registered by an earlier login while it lists this login's redirect URIs; the SDK discards it if
    // the issuer changed. Authorization servers match redirect URIs exactly, so a new port needs a new registration.
    if (registeredClient && coversRedirects(registeredClient, registered))
      yield* Effect.promise(() => store.saveClientInformation(registeredClient))
    let reached = "127.0.0.1"
    let authorizationUrl: URL | undefined
    const oauthProvider = provider({
      target: input.target,
      store,
      clientMetadataUrl: cimd ? CLIENT_METADATA_URL : undefined,
      discovery: { ...discovery, resourceMetadataUrl: resourceMetadataUrl?.toString() },
      redirect: {
        url: () => oauth?.redirect_uri ?? loopback(reached),
        registered,
        state,
        open: (url) => {
          authorizationUrl = url
          return run(Effect.logInfo("mcp oauth awaiting authorization", fields))
        },
      },
    })

    const finalize = Effect.gen(function* () {
      const tokens = yield* Effect.promise(() => store.tokens())
      if (!tokens) return yield* Effect.fail(new Error(`MCP server "${input.name}" did not return OAuth tokens`))
      const client = yield* Effect.promise(() => store.clientInformation())
      yield* Effect.logInfo("mcp oauth authorization completed", {
        ...fields,
        hasRefreshToken: Boolean(tokens.refresh_token),
        expiresIn: tokens.expires_in,
      })
      return toCredential({
        methodID: input.methodID,
        serverUrl: input.target.config.url,
        tokens,
        client,
        now: yield* Clock.currentTimeMillis,
        scope: authorizationUrl?.searchParams.get("scope") ?? undefined,
        discovery: input.target.metadata
          ? undefined
          : {
              authorizationServer: discovery.authorizationServerUrl,
              resource: selectResource(input.target, discovery.resourceMetadata?.resource).toString(),
            },
      })
    })

    yield* Effect.tryPromise({
      try: () => auth(oauthProvider, { serverUrl: input.target.url, scope: oauth?.scope ?? challenge.scope, fetchFn }),
      catch: toError,
    })

    if (!authorizationUrl)
      return yield* Effect.fail(new Error(`MCP server "${input.name}" did not provide an authorization URL`))

    const completed = yield* Deferred.make<Credential.OAuth, Error>()
    yield* Deferred.await(code).pipe(
      Effect.flatMap((value) => {
        if (value.host === `localhost:${port}`) reached = "localhost"
        const respond = (error?: string) => OauthLoopback.answer(value.response, input.name, error)
        return Effect.tryPromise({
          try: () =>
            auth(oauthProvider, {
              serverUrl: input.target.url,
              authorizationCode: value.code,
              iss: value.iss,
              scope: oauth?.scope ?? challenge.scope,
              fetchFn,
            }),
          catch: toError,
        }).pipe(
          Effect.flatMap(() => finalize),
          Effect.tap(() => respond()),
          Effect.tapError((error) => respond(error.message)),
          Effect.onInterrupt(() => Effect.sync(() => value.response?.destroy())),
        )
      }),
      Effect.onErrorIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("mcp oauth authorization failed", { errors: ErrorSummary.from(Cause.squash(cause)) }),
      ),
      Effect.annotateLogs(fields),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(completed, exit)),
      Effect.forkScoped({ startImmediately: true }),
    )

    return {
      url: authorizationUrl.toString(),
      instructions: `Authorize ${input.name} in your browser. This window will close automatically.`,
      mode: "auto" as const,
      callback: Deferred.await(completed),
      // A pasted URL is held to the same checks as the browser's redirect, but a wrong paste keeps the login waiting.
      submit: (pasted: string) =>
        OauthRedirect.submit({
          state,
          callback: code,
          // The host tells which registered redirect the server sent the browser to, as in the callback above.
          received: (value, params, url) => ({ code: value, iss: params.get("iss") ?? undefined, host: url.host }),
        })(pasted).pipe(Effect.tap(() => Effect.logInfo("mcp oauth redirect pasted", fields))),
    }
  }).pipe(
    Effect.onError((cause) =>
      Effect.logWarning("mcp oauth authorization setup failed", {
        server: input.name,
        methodID: input.methodID,
        errors: ErrorSummary.from(Cause.squash(cause)),
      }),
    ),
  )
