import { Clock, Context, Duration, Effect, Layer, Option, Stream } from "effect"
import { Text } from "@opencode/util/text"
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http"
import { AIError, HttpContext, HttpRateLimitDetails } from "../schema/errors.js"
import { parseTimeouts, type ClientTls, type RequestTimeout, type Timeouts } from "../schema/options.js"
import { classifyProviderFailure, providerErrorMessage } from "../provider-error.js"
import {
  BodyTimeoutError,
  ClientMiddleware,
  composeMiddleware,
  CurrentMiddleware,
  CurrentTimeout,
  CurrentTls,
  headerDetails,
  httpError,
  rootCause,
  Service,
  type HttpMiddleware,
  type HttpOperation,
  type Interface,
} from "./executor-service.js"

export {
  ClientMiddleware,
  composeMiddleware,
  CurrentMiddleware,
  CurrentTimeout,
  CurrentTls,
  responseBytes,
  responseHttp,
  responseStream,
  responseText,
  Service,
  withMiddleware,
} from "./executor-service.js"
export type { HttpHandler, HttpMiddleware, Interface, RequestExecutorService } from "./executor-service.js"

const clampRetryAfterMs = (millis: number) => Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(millis)))

// retry-after is RFC 9110 delay-seconds, `1*DIGIT`. retry-after-ms is the
// de-facto millisecond variant and takes an unsigned decimal: digits with an
// optional fraction. Both reject the other spellings Number() accepts (hex,
// exponent, signs), so a malformed header falls through instead of becoming an
// invented wait.
const DELAY_SECONDS = /^\d+$/
const MILLISECONDS = /^\d+(?:\.\d+)?$/

// Date.parse with a calendar check, the local equivalent of core's
// ModelRouteLimits.parseAbsoluteTime (#713; ai does not depend on core, and
// this file already keeps local guards for its sibling parsers): Date.parse
// silently rolls overflow days such as Feb 30 into the next month instead of
// returning NaN, so an ISO date's components must round-trip through a real
// calendar date before the parsed instant is trusted.
const MONTH_NUMBERS: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

/** Calendar components of a non-ISO date whose parts are named or ordered unambiguously
 * (#798): "Feb 30 2026", "30 Feb 2026", "2026/02/30". Ambiguous numeric forms (02/03/2026)
 * and shapes without named components keep the lenient bare-parse behaviour. */
function namedDateParts(text: string): readonly [number, number, number] | undefined {
  const ymd = /(\d{4})[/.](\d{1,2})[/.](\d{1,2})(?!\d)/.exec(text)
  if (ymd) return [Number(ymd[1]), Number(ymd[2]), Number(ymd[3])]
  const monthFirst =
    /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/i.exec(text)
  if (monthFirst) return [Number(monthFirst[3]), MONTH_NUMBERS[monthFirst[1].toLowerCase()], Number(monthFirst[2])]
  const dayFirst =
    /(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})(?!\d)/i.exec(text)
  if (dayFirst) return [Number(dayFirst[3]), MONTH_NUMBERS[dayFirst[2].toLowerCase()], Number(dayFirst[1])]
  return undefined
}

const parseHttpDate = (text: string): number | undefined => {
  const date = Date.parse(text)
  if (Number.isNaN(date)) return undefined
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)
  const parts = iso ? ([Number(iso[1]), Number(iso[2]), Number(iso[3])] as const) : namedDateParts(text)
  if (parts) {
    const [year, month, day] = parts
    const probe = new Date(0)
    probe.setUTCFullYear(year, month - 1, day)
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day)
      return undefined
  }
  // V8 rolls hour 24 into the next day instead of returning NaN (minutes/seconds 60+ are
  // Invalid), so a time part must not carry hour > 23 (RFC 3339 time-hour is 00-23).
  const time = /[T ](\d{2}):\d{2}/i.exec(text)
  if (time && Number(time[1]) > 23) return undefined
  return date
}

const retryAfterMs = (headers: Record<string, string>) => {
  // A blank header value is absent, not an authored 0: Number("") === 0 would
  // otherwise discard a valid retry-after carried by the same response.
  const millisHeader = headers["retry-after-ms"]?.trim()
  if (millisHeader && MILLISECONDS.test(millisHeader)) {
    const millis = Number(millisHeader)
    if (Number.isFinite(millis)) return clampRetryAfterMs(millis)
  }

  const value = headers["retry-after"]?.trim()
  if (!value) return undefined

  const seconds = Number(value)
  // Any other numeric spelling is malformed, and Date.parse would read "-5" or "1.5" as a past date.
  if (Number.isFinite(seconds)) return DELAY_SECONDS.test(value) ? clampRetryAfterMs(seconds * 1000) : undefined

  const date = parseHttpDate(value)
  if (date !== undefined) return clampRetryAfterMs(date - Date.now())
  return undefined
}

const addRateLimitValue = (target: Record<string, string>, key: string, value: string) => {
  if (key.length > 0)
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
}

const rateLimitDetails = (headers: Record<string, string>) => {
  const limit: Record<string, string> = {}
  const remaining: Record<string, string> = {}
  const reset: Record<string, string> = {}

  Object.entries(headers).forEach(([name, value]) => {
    const openaiLimit = /^x-ratelimit-limit-(.+)$/.exec(name)?.[1]
    if (openaiLimit) return addRateLimitValue(limit, openaiLimit, value)

    const openaiRemaining = /^x-ratelimit-remaining-(.+)$/.exec(name)?.[1]
    if (openaiRemaining) return addRateLimitValue(remaining, openaiRemaining, value)

    const openaiReset = /^x-ratelimit-reset-(.+)$/.exec(name)?.[1]
    if (openaiReset) return addRateLimitValue(reset, openaiReset, value)

    const anthropic = /^anthropic-ratelimit-(.+)-(limit|remaining|reset)$/.exec(name)
    if (!anthropic) return
    if (anthropic[2] === "limit") return addRateLimitValue(limit, anthropic[1], value)
    if (anthropic[2] === "remaining") return addRateLimitValue(remaining, anthropic[1], value)
    return addRateLimitValue(reset, anthropic[1], value)
  })

  if (Object.keys(limit).length === 0 && Object.keys(remaining).length === 0 && Object.keys(reset).length === 0)
    return undefined

  return new HttpRateLimitDetails({
    limit: Object.keys(limit).length === 0 ? undefined : limit,
    remaining: Object.keys(remaining).length === 0 ? undefined : remaining,
    reset: Object.keys(reset).length === 0 ? undefined : reset,
  })
}

/** Rate-limit details a response advertises, on success as well as failure, with the stated retry delay.
 * Undefined when it carries none. */
export const responseRateLimit = (headers: Record<string, string>) => {
  const normalized = Headers.fromInput(headers)
  const details = rateLimitDetails(normalized)
  const delay = retryAfterMs(normalized)
  if (details === undefined && delay === undefined) return undefined
  return { limit: details?.limit, remaining: details?.remaining, reset: details?.reset, retryAfterMs: delay }
}

const MAX_BODY_CHARS = 2000
const MAX_ERROR_BODY_BYTES = 64 * 1024

const requestTarget = (url: string) => {
  const parsed = URL.parse(url)
  return parsed ? `${parsed.origin}${parsed.pathname}` : url.split(/[?#]/)[0]
}

// Without a recognized message, show the raw body so the provider's explanation is never dropped.
export const providerMessage = (status: number, body: string | void, request?: HttpClientRequest.HttpClientRequest) => {
  const fallback = `Provider request failed with HTTP ${status}`
  const text = body?.trim() ?? ""
  const message = providerErrorMessage(text)
  if (message) return message
  // Gateway and proxy HTML error pages are markup, not an explanation.
  if (!text || /^<(?:!doctype|html)/i.test(text))
    return request?.url ? `${fallback} (${request.method} ${requestTarget(request.url)})` : fallback
  return `${fallback}: ${text.length > MAX_BODY_CHARS ? `${Text.truncate(text, MAX_BODY_CHARS)}…` : text}`
}

const statusError = (response: HttpClientResponse.HttpClientResponse) =>
  response.status < 400 ? Effect.succeed(response) : Effect.flatMap(failedResponse(response), Effect.fail)

/** The failure a failed response reports, classified from its status, headers and body. */
export const failedResponse = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    // Classification sees only the prefix when a provider sends an oversized error body.
    let remaining = MAX_ERROR_BODY_BYTES
    const decoder = new TextDecoder()
    const result = yield* response.stream.pipe(
      Stream.map((chunk) => {
        const bytes = chunk.subarray(0, remaining)
        remaining -= bytes.byteLength
        return { bytes, done: remaining === 0 }
      }),
      Stream.takeUntil((chunk) => chunk.done),
      Stream.runFold(
        () => "",
        (text, chunk) => text + decoder.decode(chunk.bytes, { stream: true }),
      ),
      Effect.map((text) => text + decoder.decode()),
      Effect.result,
    )
    return httpFailure({
      message: providerMessage(
        response.status,
        result._tag === "Success" ? result.success : undefined,
        response.request,
      ),
      url: response.request.url,
      status: response.status,
      responseHeaders: headerDetails(response.headers),
      responseBody: result._tag === "Success" ? result.success : undefined,
      cause: result._tag === "Failure" ? rootCause(result.failure) : undefined,
    })
  })

/** Preserve HTTP diagnostics for executor and externally captured failures alike. */
export const httpFailure = (input: {
  readonly message: string
  readonly url?: string | undefined
  readonly status?: number | undefined
  readonly data?: unknown
  readonly responseHeaders?: Record<string, string> | undefined
  readonly responseBody?: string | undefined
  readonly cause?: unknown
}) => {
  const headers = Headers.fromInput(input.responseHeaders)
  return new AIError({
    reason: classifyProviderFailure({
      message: input.message,
      status: input.status,
      data: input.data,
      rawBody: input.responseBody,
      retryAfterMs: retryAfterMs(headers),
      rateLimit: rateLimitDetails(headers),
      cause: input.cause,
      http:
        input.status === undefined || input.url === undefined
          ? undefined
          : new HttpContext({ url: input.url, status: input.status, headers }),
    }),
  })
}

const toTimeoutMs = (duration: Duration.Duration) =>
  Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(Duration.toMillis(duration))))

const timeoutError = (
  url: string,
  operation: HttpOperation,
  message: string,
  scope: AIError.Timeout["scope"],
  timeoutMs?: number,
  http?: HttpContext,
) => new AIError({ reason: new AIError.Timeout({ message, operation, scope, timeoutMs, url, http }) })

const bodyTimeoutError = (
  response: HttpClientResponse.HttpClientResponse,
  scope: BodyTimeoutError["scope"],
  timeoutMs: number,
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.DecodeError({
      request: response.request,
      response,
      cause: new BodyTimeoutError(scope, timeoutMs),
    }),
  })

// A response with one of these statuses has no body to re-wrap.
const NO_BODY = new Set([101, 204, 205, 304])

/**
 * Re-wraps the body behind the chunk and whole-request limits, so every way of reading it (`stream`, `text`, `json`,
 * `formData`, ...) fails cleanly once it stalls.
 */
const withBodyTimeouts = (
  raw: HttpClientResponse.HttpClientResponse,
  limits: {
    readonly chunk: Duration.Duration
    readonly total: Duration.Duration
    readonly deadline: number | undefined
  },
): Effect.Effect<HttpClientResponse.HttpClientResponse> => {
  if (NO_BODY.has(raw.status) || (!Duration.isFinite(limits.chunk) && limits.deadline === undefined))
    return Effect.succeed(raw)
  const chunked = raw.stream.pipe(
    Stream.catchIf(
      (error) => error.reason._tag === "EmptyBodyError",
      () => Stream.empty,
    ),
    Stream.timeoutOrElse({
      duration: limits.chunk,
      orElse: () => Stream.fail(bodyTimeoutError(raw, "chunk", toTimeoutMs(limits.chunk))),
    }),
  )
  const deadline = limits.deadline
  const body =
    deadline === undefined
      ? chunked
      : Stream.unwrap(
          Effect.map(Clock.currentTimeMillis, (now) =>
            chunked.pipe(
              Stream.interruptWhen(
                Effect.sleep(Duration.millis(Math.max(0, deadline - now))).pipe(
                  Effect.andThen(Effect.fail(bodyTimeoutError(raw, "total", toTimeoutMs(limits.total)))),
                ),
              ),
            ),
          ),
        )
  return Stream.toReadableStreamEffect(body).pipe(
    Effect.map((readable) =>
      HttpClientResponse.fromWeb(raw.request, new Response(readable, { status: raw.status, headers: raw.headers })),
    ),
  )
}

/** The executor over `http`. */
export const make = (http: HttpClient.HttpClient): Interface => {
  const executeOnce = (
    request: HttpClientRequest.HttpClientRequest,
    middleware: HttpMiddleware | undefined,
    timeouts: Timeouts,
  ) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const total = timeouts.total
      const headersLimit = Duration.min(timeouts.headers, total)
      // A whole-request budget shorter than the header limit is the one that elapses first.
      const headersScope = Duration.isLessThan(total, timeouts.headers) ? "total" : "headers"
      const send = !middleware
        ? http.execute(request).pipe(Effect.mapError((error) => httpError({ error, request, operation: "request" })))
        : middleware(request, (input) =>
            http
              .execute(input)
              .pipe(Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause))))),
          ).pipe(
            // A middleware may fail the call with its own AIError, e.g. a refusal it decided on.
            Effect.mapError((error) =>
              error instanceof AIError ? error : httpError({ error, request, operation: "request" }),
            ),
          )
      const raw = yield* send.pipe(
        Effect.timeoutOrElse({
          duration: headersLimit,
          orElse: () =>
            Effect.fail(
              timeoutError(
                request.url,
                "request",
                "Timed out waiting for response headers",
                headersScope,
                toTimeoutMs(headersLimit),
              ),
            ),
        }),
      )
      const deadline = Duration.isFinite(total) ? started + Duration.toMillis(total) : undefined
      const response = yield* withBodyTimeouts(raw, {
        chunk: timeouts.chunk,
        total,
        deadline,
      })
      return yield* statusError(response)
    })
  return Service.of({
    // Scoped middleware and timeouts are cleared while the request runs, so a request a middleware makes itself
    // isn't wrapped again and starts with default timeouts. Client middleware wraps scoped middleware.
    execute: (request, next) =>
      Effect.gen(function* () {
        const middleware = composeMiddleware(yield* ClientMiddleware, composeMiddleware(yield* CurrentMiddleware, next))
        const timeouts = yield* CurrentTimeout
        const redacted = yield* Headers.CurrentRedactedNames
        return yield* executeOnce(request, middleware, timeouts).pipe(
          Effect.provideService(CurrentMiddleware, undefined),
          Effect.provideService(CurrentTimeout, CurrentTimeout.defaultValue()),
          Effect.provideService(Headers.CurrentRedactedNames, [...redacted, "api-key", "x-goog-api-key"]),
        )
      }),
  })
}

/** The executor over the `HttpClient` in context. */
export const current = HttpClient.HttpClient.useSync(make)

export const layer: Layer.Layer<Service, never, HttpClient.HttpClient> = Layer.effect(Service, current)

export type Http = HttpClient.HttpClient

/**
 * The context a custom API's stream runs in: an `HttpClient` that sends through `execute` with `middleware`. A failed
 * status fails as a `StatusCodeError` whose cause is the classified `AIError`, its response rebuilt from the body the
 * executor read.
 */
export const clientContext = (execute: Interface["execute"], middleware: HttpMiddleware | undefined) =>
  Context.make(
    HttpClient.HttpClient,
    // `makeWith` rather than `make`: the executor's own client traces requests, so this one adds no span or header.
    HttpClient.makeWith(
      (effect: Effect.Effect<HttpClientRequest.HttpClientRequest, HttpClientError.HttpClientError>) =>
        Effect.flatMap(effect, (request) =>
          execute(request, middleware).pipe(Effect.mapError((error) => clientError(request, error))),
        ),
      Effect.succeed,
    ),
  )

const clientError = (request: HttpClientRequest.HttpClientRequest, error: AIError) => {
  const http = error.reason._tag === "Network" || error.reason._tag === "Timeout" ? undefined : error.reason.http
  return new HttpClientError.HttpClientError({
    reason:
      http === undefined
        ? new HttpClientError.TransportError({ request, cause: error, description: error.message })
        : new HttpClientError.StatusCodeError({
            request,
            response: HttpClientResponse.fromWeb(
              request,
              new Response(error.reason.body ?? null, { status: http.status, headers: http.headers }),
            ),
            cause: error,
          }),
  })
}

/** Sends `request` with the `HttpClient` in context as `fetch` would: a failed status is a response, and no trace headers. */
export const fetchResponse = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.catch((error) =>
      error.reason._tag === "StatusCodeError" ? Effect.succeed(error.reason.response) : Effect.fail(error),
    ),
  )

/** The `HttpClient` in context, for a client to provide to the downloads it makes. */
export const httpContext = HttpClient.HttpClient.useSync((http) => Context.make(HttpClient.HttpClient, http))

export const fetchHttp: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer

/** `fetchHttp` sending through `fetch` instead of `globalThis.fetch`. */
export const fetchHttpWith = (fetch: typeof globalThis.fetch): Layer.Layer<HttpClient.HttpClient> =>
  Layer.effect(
    HttpClient.HttpClient,
    HttpClient.HttpClient.useSync((client) =>
      HttpClient.transformResponse(client, Effect.provideService(FetchHttpClient.Fetch, fetch)),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

/**
 * Sends through `execute`, presenting `tls` on each request. Apply it only where a provider request is sent, so
 * downloads made through the plain executor never carry the certificate. The executor's HTTP client reads `CurrentTls`.
 */
export const withTls = (execute: Interface["execute"], tls: ClientTls | undefined): Interface["execute"] =>
  tls ? (request, middleware) => execute(request, middleware).pipe(Effect.provideService(CurrentTls, tls)) : execute

/** Sends through `execute` with `timeout` applied to the request and its response body. */
export const withTimeout = (
  execute: Interface["execute"],
  timeout: RequestTimeout | undefined,
): Interface["execute"] => {
  if (timeout === undefined) return execute
  return (request, middleware) =>
    Option.match(parseTimeouts(timeout), {
      onNone: () =>
        Effect.fail(
          new AIError({
            reason: new AIError.InvalidRequest({ message: "http.timeout is not a valid timeout" }),
          }),
        ),
      onSome: (timeouts) => execute(request, middleware).pipe(Effect.provideService(CurrentTimeout, timeouts)),
    })
}

/**
 * Per-call middleware that sends through `fetch` instead of the executor's HTTP client. Executor middleware and
 * `middleware` still wrap the call, and status classification still applies.
 */
export const withFetch = (
  fetch: typeof globalThis.fetch | undefined,
  middleware?: HttpMiddleware,
): HttpMiddleware | undefined => {
  if (fetch === undefined) return middleware
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    HttpClient.execute(request).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    )
  return middleware === undefined ? send : (request) => middleware(request, send)
}

/**
 * Runs `effect` with fetch-based HTTP clients returning redirects instead of following them, so the caller decides
 * which headers reach each hop.
 */
export const withoutRedirects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.contextWith((context: Context.Context<never>) =>
    effect.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        ...Context.getOrUndefined(context, FetchHttpClient.RequestInit),
        redirect: "manual",
      }),
    ),
  )

export * as RequestExecutor from "./executor.js"
