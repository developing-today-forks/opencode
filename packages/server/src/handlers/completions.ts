import { Generate } from "@opencode/core/generate"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Cause, Effect, Option, Result, Stream } from "effect"
import { Headers, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { locationErrors } from "../location"
import { Completions } from "@opencode/core/completions"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { ModelRoute } from "@opencode/core/model-route"
import { Embeddings } from "@opencode/core/embeddings"
import { SystemOne } from "@opencode/core/systemone"
import { transcriptionRoute } from "./transcriptions"
import { OpenAIFacadeResponse } from "@opencode/core/openai-facade-response"

const streamErrorMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message
    : "completion failed"
}

/**
 * Whether a streaming failure is the quota/rate-limit class (#1441):
 * Generate surfaces that class as its own tagged error, so a stream
 * that fails before (or instead of) producing output answers in the
 * door's established error form, typed as a rate-limit failure, with
 * the provider's message — reset hint included — preserved.
 */
const streamIsQuota = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return (
    !!error &&
    typeof error === "object" &&
    "_tag" in error &&
    (error as { _tag?: unknown })._tag === "Generate.QuotaError"
  )
}

/**
 * The JSON body bound for the completions façades (#2314): a JSON API
 * request carries a conversation history plus inline media, so the cap
 * is generous — 16 MiB — but it is a hard bound enforced WHILE
 * reading, never after materialization. A declared content-length over
 * the bound is refused up front; a chunked body (no declared length)
 * is cut off the moment its streamed total crosses the bound, and the
 * handler answers a deterministic 413 instead of buffering the rest.
 * The transcription door (#2433) enforces the same shape for its
 * multipart bodies; this is that pattern generalized to JSON.
 */
export const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024

export interface BoundedJsonBody {
  readonly raw: string
  readonly body: unknown
  /** Non-null when the body crossed the bound: the 413 message. */
  readonly tooLarge: string | null
}

const tooLargeMessage = (observed: string, limit: number) =>
  `request body is too large: ${observed}; the JSON body limit is ${limit} bytes`

/**
 * Read a JSON request body under a byte bound (oracle: `limit`). The
 * streamed cutoff uses takeUntilEffect exactly like the transcription
 * reader, so a body that stalls after crossing the bound is answered
 * 413 from the bytes already delivered instead of being waited on.
 * A failed read keeps the old discipline: raw "" / body null, which
 * the callers' wire validation answers as before.
 */
export const readBoundedJsonBody = (
  request: HttpServerRequest.HttpServerRequest,
  limit: number = MAX_JSON_BODY_BYTES,
) =>
  Effect.gen(function* () {
    const declaredLength = Number(Option.getOrElse(Headers.get(request.headers, "content-length"), () => ""))
    if (Number.isFinite(declaredLength) && declaredLength > limit)
      return {
        raw: "",
        body: null,
        tooLarge: tooLargeMessage(`content-length declares ${declaredLength} bytes`, limit),
      } satisfies BoundedJsonBody
    let streamedTotal = 0
    const read = yield* Effect.result(
      request.stream.pipe(
        Stream.takeUntilEffect((chunk) =>
          Effect.sync(() => {
            streamedTotal += chunk.length
            return streamedTotal > limit
          }),
        ),
        Stream.runCollect,
      ),
    )
    if (streamedTotal > limit)
      return {
        raw: "",
        body: null,
        tooLarge: tooLargeMessage("it crossed the limit while reading", limit),
      } satisfies BoundedJsonBody
    if (Result.isFailure(read)) return { raw: "", body: null, tooLarge: null } satisfies BoundedJsonBody
    const bytes = new Uint8Array(streamedTotal)
    let offset = 0
    for (const chunk of read.success) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    const raw = new TextDecoder().decode(bytes)
    try {
      return { raw, body: JSON.parse(raw), tooLarge: null } satisfies BoundedJsonBody
    } catch {
      return { raw, body: null, tooLarge: null } satisfies BoundedJsonBody
    }
  })

/**
 * The request body as raw text plus its parsed form, read under
 * MAX_JSON_BODY_BYTES (#2314). The raw text is the pass-through
 * candidate (#1146): on a dialect match Generate forwards it
 * byte-for-byte, so the door must not round-trip it through JSON first.
 * Unparseable bodies parse to null and fail wire validation as before.
 */
const requestBody = (ctx: { request: HttpServerRequest.HttpServerRequest }) => readBoundedJsonBody(ctx.request)

const errorResponse = (status: number, message: string, type: string, code?: string) =>
  HttpServerResponse.jsonUnsafe(Completions.errorBody(message, type, code), { status })

// Design §2 error mapping (#1441): quota/rate-limit failures answer
// 429 with the provider's message (reset hint included) preserved;
// selection failures are the caller's 400; everything else upstream
// stays the generic 502.
const serviceError = (error: Generate.CompletionError) =>
  error._tag === "Generate.ModelSelectionError"
    ? errorResponse(400, error.message, "invalid_request_error")
    : error._tag === "Generate.QuotaError"
      ? errorResponse(429, error.message, "rate_limit_error")
      : errorResponse(502, error.message, "server_error")

const messagesErrorResponse = (status: number, message: string, type: string) =>
  HttpServerResponse.jsonUnsafe(Completions.messagesErrorBody(message, type), { status })

const messagesServiceError = (error: Generate.CompletionError) =>
  error._tag === "Generate.ModelSelectionError"
    ? messagesErrorResponse(400, error.message, "invalid_request_error")
    : error._tag === "Generate.QuotaError"
      ? messagesErrorResponse(429, error.message, "rate_limit_error")
      : messagesErrorResponse(502, error.message, "api_error")

const systemOneGenerateError = (error: Generate.Error) => {
  if (error instanceof Generate.InvalidRequestError)
    return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(error.message), { status: 400 })
  if (error instanceof Generate.ModelNotFoundError || error instanceof Generate.UnsupportedModelError)
    return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(error.message), { status: 400 })
  if (error instanceof Generate.ProviderRequestError)
    return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(error.message), {
      status: error.status ?? 502,
    })
  return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(error.message), { status: 503 })
}

export const CompletionsHandler = HttpApiBuilder.group(Api, "server.completions", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    const services = locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))
    // The routes /v1/models advertises (#1413, design §2): this
    // Location's configured model_routes as the catalog presents them
    // — the enabled models on the opencode-route provider, which is
    // exactly the set the resolver can serve (a route whose targets
    // have all left the catalog, or which config disables, never
    // enters that set). Derived per request, so a config reload is
    // reflected without a restart, and the list and the single-model
    // lookup below are built from the same set and always agree.
    const advertisedRoutes = Effect.gen(function* () {
      const models = yield* Model.Service
      const available = yield* models.available()
      return available.filter((model) => model.providerID === ModelRoute.PROVIDER_ID).map((model) => String(model.id))
    })
    return handlers
      .handleRaw("completions.chat", (ctx) =>
        Effect.gen(function* () {
          const { raw, body, tooLarge } = yield* requestBody(ctx)
          if (tooLarge) return errorResponse(413, tooLarge, "invalid_request_error", "request_too_large")
          const parsed = Completions.parseChatRequest(body)
          if (!parsed.ok) return errorResponse(400, parsed.error, "invalid_request_error")
          const input = { ...parsed.value.input, dialect: "chat" as const, rawBody: raw }
          const generate = yield* Generate.Service
          const meta = {
            id: Completions.completionId(),
            created: Math.floor(Date.now() / 1000),
            model: parsed.value.modelLabel,
          }
          if (!parsed.value.stream) {
            const result = yield* Effect.result(generate.complete(input))
            if (Result.isFailure(result)) return serviceError(result.failure)
            return HttpServerResponse.jsonUnsafe(Completions.completionBody({ ...meta, response: result.success }))
          }
          const translator = new Completions.ChatStreamTranslator(meta)
          const frames = generate.stream(input).pipe(
            Stream.flatMap((event) => Stream.fromIterable(translator.push(event))),
            // A failed stream is one error frame and then [DONE], the same
            // framing the doors write whether or not output had started.
            Stream.catchCause((cause) =>
              Stream.make(
                Completions.errorFrame(
                  streamErrorMessage(cause),
                  streamIsQuota(cause) ? "rate_limit_error" : "server_error",
                ),
              ),
            ),
            Stream.concat(Stream.make(Completions.DONE_FRAME)),
            Stream.provide(services),
          )
          return HttpServerResponse.stream(frames.pipe(Stream.encodeText), {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          })
        }).pipe(Effect.provide(services), locationErrors),
      )
      .handleRaw("completions.responses", (ctx) =>
        Effect.gen(function* () {
          const { raw, body, tooLarge } = yield* requestBody(ctx)
          if (tooLarge) return errorResponse(413, tooLarge, "invalid_request_error", "request_too_large")
          const parsed = Completions.parseResponsesRequest(body)
          if (!parsed.ok) return errorResponse(400, parsed.error, "invalid_request_error")
          const generate = yield* Generate.Service
          const store = yield* OpenAIFacadeResponse.Service
          const meta = {
            id: Completions.responseId(),
            created: Math.floor(Date.now() / 1000),
            model: parsed.value.modelLabel,
          }
          // Chain resolution (#1149, design §4): the referenced row's
          // stored items are the cumulative history, so exactly one row
          // is loaded and prepended to this turn's input. An unknown or
          // expired id is OpenAI's 404 `response_not_found`; a chain
          // already at the depth bound is a 400 asking for a full resend.
          let input = parsed.value.input
          let parent: OpenAIFacadeResponse.Stored | undefined
          if (parsed.value.previousResponseId) {
            parent = yield* store.get(parsed.value.previousResponseId)
            if (!parent)
              return errorResponse(
                404,
                `response not found: ${parsed.value.previousResponseId}`,
                "invalid_request_error",
                "response_not_found",
              )
            if (parent.depth >= OpenAIFacadeResponse.MAX_CHAIN_DEPTH)
              return errorResponse(
                400,
                `previous_response_id chain is already ${OpenAIFacadeResponse.MAX_CHAIN_DEPTH} links deep; resend the full input to start a new chain`,
                "invalid_request_error",
              )
            const chained = Completions.chainResponsesInput(parsed.value, parent.responseItems)
            if (!chained.ok) return errorResponse(400, chained.error, "invalid_request_error")
            input = chained.input
          }
          // Pass-through (#1146, spec §3): an unchained request may forward
          // its raw body on a dialect match. A chained request never does —
          // its raw body names a façade-owned previous_response_id and
          // carries only this turn's items, while the provider needs the
          // history the chain resolution just materialized into `input`;
          // the store records no native/translated provenance that would
          // license forwarding the façade-owned id upstream.
          const generateInput = parsed.value.previousResponseId
            ? input
            : { ...input, dialect: "responses" as const, rawBody: raw }
          // Every completed response — streamed or not — is persisted so
          // it can be chained from. A store failure must not lose an
          // answer the provider already produced: it is logged loudly,
          // and the id simply will not resolve for a later chain (404).
          const persist = (
            outputItems: ReadonlyArray<Record<string, unknown>>,
            usage: Record<string, unknown> | undefined,
          ) =>
            store
              .put({
                id: meta.id,
                createdAt: meta.created * 1000,
                ...(parsed.value.previousResponseId ? { previousResponseId: parsed.value.previousResponseId } : {}),
                depth: parent ? parent.depth + 1 : 0,
                model: parsed.value.modelLabel,
                resolvedModel: parsed.value.modelRef,
                requestItems: parsed.value.items,
                responseItems: [...(parent?.responseItems ?? []), ...parsed.value.items, ...outputItems],
                ...(usage ? { usage } : {}),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to persist façade response for chaining", { cause }),
                ),
              )
          if (!parsed.value.stream) {
            const result = yield* Effect.result(generate.complete(generateInput))
            if (Result.isFailure(result)) return serviceError(result.failure)
            const responseBody = Completions.responsesBody({
              ...meta,
              response: result.success,
              previousResponseId: parsed.value.previousResponseId,
            })
            yield* persist(responseBody.output, responseBody.usage)
            return HttpServerResponse.jsonUnsafe(responseBody)
          }
          const translator = new Completions.ResponsesStreamTranslator({
            ...meta,
            previousResponseId: parsed.value.previousResponseId,
          })
          const frames = generate.stream(generateInput).pipe(
            // On the finish event the translator has accumulated the
            // full text and tool calls; persist before the terminal
            // frame goes out so the id is chainable once the client
            // has seen response.completed.
            Stream.tap((event) =>
              event.type === "finish"
                ? persist(translator.outputItems(), Completions.responsesUsageBody(event.usage))
                : Effect.void,
            ),
            Stream.flatMap((event) => Stream.fromIterable(translator.push(event))),
            // The translator failure frame continues the stream
            // sequence numbers (#1442) instead of restarting them;
            // a quota failure carries the #1441 rate-limit code.
            Stream.catchCause((cause) =>
              Stream.make(
                translator.failureFrame(
                  streamErrorMessage(cause),
                  streamIsQuota(cause) ? "rate_limit_exceeded" : undefined,
                ),
              ),
            ),
            Stream.provide(services),
          )
          const all = Stream.make(translator.start()).pipe(Stream.concat(frames))
          return HttpServerResponse.stream(all.pipe(Stream.encodeText), {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          })
        }).pipe(Effect.provide(services), locationErrors),
      )
      .handleRaw("completions.embeddings", (ctx) =>
        Effect.gen(function* () {
          const bounded = yield* readBoundedJsonBody(ctx.request)
          if (bounded.tooLarge)
            return errorResponse(413, bounded.tooLarge, "invalid_request_error", "request_too_large")
          const parsed = Embeddings.parseEmbeddingsRequest(bounded.body)
          if (!parsed.ok) return errorResponse(400, parsed.error, "invalid_request_error")
          const embeddings = yield* Embeddings.Service
          const result = yield* Effect.result(
            embeddings.embed({
              model: parsed.value.model,
              inputs: parsed.value.inputs,
              ...(parsed.value.dimensions !== undefined ? { dimensions: parsed.value.dimensions } : {}),
            }),
          )
          if (Result.isFailure(result)) return errorResponse(502, result.failure.message, "server_error")
          return HttpServerResponse.jsonUnsafe(
            Embeddings.embeddingsBody({
              model: parsed.value.modelLabel,
              vectors: result.success.vectors,
              promptTokens: result.success.promptTokens,
              encodingFormat: parsed.value.encodingFormat,
            }),
          )
        }).pipe(Effect.provide(services), locationErrors),
      )
      .handleRaw("completions.transcriptions", (ctx) =>
        transcriptionRoute(ctx).pipe(Effect.provide(services), locationErrors),
      )
      .handleRaw("completions.systemone", (ctx) =>
        Effect.gen(function* () {
          // The door's own error discipline (#690 in the door): a
          // malformed body is a 400 in the plain {error} envelope,
          // never a 500 from the upstream path, and an array body is
          // refused before anything reaches upstream (#2938 guard).
          const bounded = yield* readBoundedJsonBody(ctx.request)
          if (bounded.tooLarge)
            return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(bounded.tooLarge), { status: 413 })
          const body = bounded.body
          if (body === null)
            return HttpServerResponse.jsonUnsafe(SystemOne.errorBody("Invalid JSON body: not valid JSON"), {
              status: 400,
            })
          if (typeof body !== "object" || body === null || Array.isArray(body))
            return HttpServerResponse.jsonUnsafe(SystemOne.errorBody("Invalid JSON body: expected an object"), {
              status: 400,
            })
          const request = body as Record<string, unknown>
          const modelRef = SystemOne.resolveModel(request.model)
          const models = yield* Model.Service
          const catalog = yield* models.available(["decision"])
          const routes = yield* models.catalog()
          const routeIDs = routes
            .filter((model) => model.providerID === ModelRoute.PROVIDER_ID)
            .map((model) => String(model.id))
            .filter(SystemOne.isDecisionRouteID)
          const catalogNativeRefs = new Set(
            catalog.filter((model) => model.type === "decision").map((model) => `${model.providerID}/${model.id}`),
          )
          const nativeCandidates = SystemOne.NATIVE_MODEL_ORDER.filter((ref) => catalogNativeRefs.has(ref))
          const resolver = yield* ModelResolver.Service
          const nativeRefs = yield* Effect.forEach(nativeCandidates, (ref) =>
            resolver.resolveDecision(Model.Ref.parse(ref)).pipe(
              Effect.map((model) => (model?.route.id === SystemOne.NATIVE_PROTOCOL_ID ? ref : undefined)),
              Effect.catch(() => Effect.succeed(undefined)),
            ),
          )
          const accepted = SystemOne.acceptedModels(
            routeIDs,
            nativeRefs.filter((ref) => ref !== undefined),
          )
          const decisionRouteRef = routeIDs.map((id) => `opencode-route/${id}`).find((ref) => ref === modelRef)
          if (decisionRouteRef !== undefined) {
            const envelope = SystemOne.parseDecisionEnvelope(request)
            if (!envelope.ok) return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(envelope.error), { status: 400 })
            const systemone = yield* SystemOne.Service
            const result = yield* Effect.result(
              systemone.decisionExecutor.run({
                model: decisionRouteRef,
                state: request.state ?? {},
                questions: request.questions ?? {},
                envelope: envelope.value.values,
              }),
            )
            if (Result.isFailure(result))
              return HttpServerResponse.jsonUnsafe(result.failure.body, { status: result.failure.status })
            return HttpServerResponse.jsonUnsafe(
              {
                model: result.success.model,
                answers: result.success.answers,
                ...(result.success.usage === undefined ? {} : { usage: result.success.usage }),
                ...(envelope.value.full ? envelope.value.echo : {}),
              },
              {
                headers: {
                  "x-opencode-decision-id": result.success.decisionId,
                  "x-opencode-decision-leg": result.success.finalLeg,
                  "x-opencode-decision-pool": result.success.pool,
                },
              },
            )
          }
          if (nativeRefs.some((ref) => ref === modelRef)) {
            const questions = SystemOne.parseDecisionQuestions(request.questions ?? {})
            if (!questions.ok)
              return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(questions.error), { status: 400 })
            const generate = yield* Generate.Service
            const result = yield* Effect.result(
              generate.decisions({
                model: Model.Ref.parse(modelRef),
                input: SystemOne.decisionInput(request.state),
                questions: questions.value,
              }),
            )
            if (Result.isFailure(result)) return systemOneGenerateError(result.failure)
            return HttpServerResponse.jsonUnsafe({
              model: modelRef,
              answers: SystemOne.standardAnswers(result.success.answers),
            })
          }
          if (!SystemOne.isClefModel(modelRef))
            return HttpServerResponse.jsonUnsafe(SystemOne.unsupportedModelBody(modelRef, accepted), { status: 400 })
          const parsed = SystemOne.parseSystemOneRequest(request)
          if (!parsed.ok) return HttpServerResponse.jsonUnsafe(SystemOne.errorBody(parsed.error), { status: 400 })
          const systemone = yield* SystemOne.Service
          const result = yield* Effect.result(
            systemone.evaluate({
              model: parsed.value.model,
              state: parsed.value.state,
              questions: parsed.value.questions,
              authHeader: ctx.request.headers.authorization,
            }),
          )
          if (Result.isFailure(result))
            return HttpServerResponse.jsonUnsafe(result.failure.body, { status: result.failure.status })
          return HttpServerResponse.jsonUnsafe({
            model: parsed.value.model,
            answers: result.success.answers,
          })
        }).pipe(Effect.provide(services), locationErrors),
      )
      .handleRaw("completions.messages", (ctx) =>
        Effect.gen(function* () {
          const { raw, body, tooLarge } = yield* requestBody(ctx)
          if (tooLarge) return messagesErrorResponse(413, tooLarge, "invalid_request_error")
          const parsed = Completions.parseMessagesRequest(body)
          if (!parsed.ok) return messagesErrorResponse(400, parsed.error, "invalid_request_error")
          const input = { ...parsed.value.input, dialect: "messages" as const, rawBody: raw }
          const generate = yield* Generate.Service
          const meta = { id: Completions.messageId(), model: parsed.value.modelLabel }
          if (!parsed.value.stream) {
            const result = yield* Effect.result(generate.complete(input))
            if (Result.isFailure(result)) return messagesServiceError(result.failure)
            return HttpServerResponse.jsonUnsafe(Completions.messagesBody({ ...meta, response: result.success }))
          }
          const translator = new Completions.MessagesStreamTranslator(meta)
          const frames = generate.stream(input).pipe(
            Stream.flatMap((event) => Stream.fromIterable(translator.push(event))),
            Stream.catchCause((cause) =>
              Stream.make(
                translator.fail(
                  streamErrorMessage(cause),
                  streamIsQuota(cause) ? "rate_limit_error" : "api_error",
                ),
              ),
            ),
            Stream.provide(services),
          )
          const all = Stream.make(translator.start()).pipe(Stream.concat(frames))
          return HttpServerResponse.stream(all.pipe(Stream.encodeText), {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          })
        }).pipe(Effect.provide(services), locationErrors),
      )
      .handleRaw("completions.models", () =>
        advertisedRoutes.pipe(
          Effect.map((routes) =>
            HttpServerResponse.jsonUnsafe({
              object: "list",
              data: [...Completions.modelsBody(routes).data, ...Embeddings.embeddingModelEntries()],
            }),
          ),
          Effect.provide(services),
          locationErrors,
        ),
      )
      .handleRaw("completions.model", (ctx) =>
        advertisedRoutes.pipe(
          Effect.map((routes) => modelByIdResponse(ctx.request.url, routes)),
          Effect.provide(services),
          locationErrors,
        ),
      )
      .handleRaw("completions.modelRef", (ctx) =>
        advertisedRoutes.pipe(
          Effect.map((routes) => modelByIdResponse(ctx.request.url, routes)),
          Effect.provide(services),
          locationErrors,
        ),
      )
  }),
)

// One model by id, shared by the :id endpoint (bare route id, or a full
// provider/model ref URL-encoded as one segment) and the raw two-segment
// :provider/:model endpoint: the id is the path suffix after /v1/models/,
// URL-decoded. Unknown ids answer a loud 404 in the OpenAI error shape.
const modelByIdResponse = (url: string, routes: readonly string[]) => {
  const raw = new URL(url, "http://localhost").pathname.slice("/v1/models/".length)
  let id = raw
  try {
    id = decodeURIComponent(raw)
  } catch {
    // A malformed escape is not a served id; it falls through to the 404.
  }
  const model = Completions.modelBody(id, routes)
  return model
    ? HttpServerResponse.jsonUnsafe(model)
    : errorResponse(404, `model not found: ${id}`, "invalid_request_error")
}
