export * as SystemOne from "./systemone.js"

/**
 * SystemOne wire translation + backend service for the systemone door
 * (#1410, parent #1146, Drew's 2026-11-02 systemone ruling).
 *
 * The façade rule is one endpoint per real standard: Jev is a Command
 * Code decision model on the `v1/systemone` contract — JSON state +
 * typed questions in, probabilities out, never text — and clef fronts
 * the same shape for OpenChamber's classifier client. This door is
 * therefore NOT a chat dialect: callers repoint from the standalone
 * clef proxy (`bin/clef-proxy.mjs` in developing-today/code, :18742)
 * to `POST /v1/systemone` here with NO contract change, and this module
 * reproduces the door's caller-visible contract exactly (recorded
 * pairs: packages/core/test/facade-parity.test.ts, systemone family;
 * HTTP level: packages/server/test/facade-parity.test.ts).
 *
 * Backend: the same one the door uses — the Cloudflare AI gateway
 * Workers AI run endpoint for the Clef family
 * (`POST <gateway>/<account>/<gatewayId>/workers-ai/run/<model>` with
 * `{state, questions}`). Only `{state, questions}` is forwarded; the
 * rest of the caller's body (model aside) is dropped, as the door
 * drops it.
 *
 * Credential story (Gate 1, #1410 comment 6590060360): read-in-place
 * with the door's exact precedence — caller `Authorization: Bearer`
 * passthrough, then env `CLOUDFLARE_API_TOKEN`, then the file
 * `~/.config/cloudflare/ai-inference-token` (account/gateway ids the
 * same way, with the door's own fallbacks). Re-read per request, so a
 * rotated token file is picked up without a restart, exactly as the
 * door's mtime cache picks it up. Nothing is copied into the
 * credential store, so there is no second copy to drift. The token is
 * a static long-lived API token: there is no refresh machinery to own;
 * if it lapses the upstream 401/403 surfaces in the door's
 * upstream-failure envelope.
 *
 * Accounting: every upstream attempt records a route_attempt row
 * through the same ModelRouteLog observer the other doors use, with
 * session_id NULL (the door convention), route_id "" (the direct-ref
 * convention), provider "cloudflare-ai-gateway" and the resolved Clef
 * model id. The gateway reports no token usage for these calls, so
 * tokens are recorded as 0/0 like the embeddings door records its
 * backend-reported counts.
 */
import { DecisionQuestion, type DecisionAnswer, type DecisionInput, type DecisionQuestions } from "@opencode/ai/effect"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ModelRouteLog } from "./model-route-log.js"
import { collectBoundedResponseBody } from "./tool/http-body.js"
import { timeoutMs } from "./util/number.js"

// ------------------------------------------------------------ translation

export const DEFAULT_MODEL = "@cf/cloudflare/clef-flash"
export const NATIVE_PROTOCOL_ID = "system-one"

/** The door's model grammar (#2410 in the door): the resolved model is
 * interpolated raw into the gateway run URL, so it is confined to the
 * Clef family in the cloudflare namespace with plain name characters
 * only — no '/', dot segments, '?', '#', whitespace or controls can be
 * represented, so a hostile model cannot rewrite the upstream path or
 * spend the token on a non-Clef model. */
export const CLEF_MODEL_GRAMMAR = /^@cf\/cloudflare\/clef[A-Za-z0-9._-]*$/

/** Legacy aliases resolve to the Clef family; an unknown explicit ref is kept for the façade to reject. */
export const resolveModel = (model: unknown): string => {
  if (model === undefined || model === null || model === "") return DEFAULT_MODEL
  if (typeof model !== "string") return String(model)
  if (model.startsWith("@cf/")) return model
  if (model === "clef") return "@cf/cloudflare/clef"
  if (model === "clef-flash") return "@cf/cloudflare/clef-flash"
  if (!model.includes("/") && model.includes("clef")) return `@cf/cloudflare/${model}`
  return model
}

export const isClefModel = (model: string) => CLEF_MODEL_GRAMMAR.test(model)

/** Decision routes use the reserved prefix to classify a catalogued route, never to accept a wildcard ref. */
export const isDecisionRouteID = (id: string) =>
  id === "decision" || (id.startsWith("decision-") && id.length > "decision-".length)

/** System One native legs in D5 §2.3 order. The live decision catalog and adapter are intersected at request time. */
export const NATIVE_MODEL_ORDER = [
  "opencode-zen/jev-1.13-free",
  "typesafe-ai/jev-latest",
  "openrouter/typesafe/jev-1.13",
  "vercel-ai-gateway/typesafe-ai/jev",
  "opencode-zen/jev-1.13",
] as const

export const acceptedModels = (routeIDs: readonly string[], nativeRefs: readonly string[]) => [
  ...Array.from(new Set(routeIDs.filter(isDecisionRouteID)))
    .toSorted()
    .map((id) => `opencode-route/${id}`),
  ...NATIVE_MODEL_ORDER.filter((ref) => nativeRefs.includes(ref)),
  "@cf/cloudflare/clef*",
]

export const unsupportedModelBody = (model: string, models: readonly string[]) =>
  errorBody(`Refused model '${model}': accepted models are ${models.join(", ")}`)

export interface ParsedDecisionQuestions {
  readonly ok: true
  readonly value: DecisionQuestions
}

export type DecisionQuestionsResult = ParsedDecisionQuestions | { readonly ok: false; readonly error: string }

const decodeDecisionQuestion = Schema.decodeUnknownOption(DecisionQuestion)

/** The native System One adapters accept the standard keyed question map and map it to their own wire shape. */
export const parseDecisionQuestions = (raw: unknown): DecisionQuestionsResult => {
  if (!isRecord(raw)) return { ok: false, error: "questions must be an object" }
  const entries = Object.entries(raw)
  if (entries.length === 0) return { ok: false, error: "questions must not be empty" }
  const questions: DecisionQuestions[number][] = []
  for (const [name, value] of entries) {
    if (!isRecord(value) || typeof value.instructions !== "string")
      return { ok: false, error: `question '${name}' must have a type and instructions` }
    let candidate: unknown
    if (value.type === "noul") {
      candidate = {
        name,
        type: "predicate",
        instructions: value.instructions,
        ...(value.criteria === undefined ? {} : { criteria: value.criteria }),
      }
    } else if (value.type === "choice") {
      if (!isRecord(value.criteria) || Object.keys(value.criteria).length === 0)
        return { ok: false, error: `choice question '${name}' must have criteria` }
      const choices: Array<{ value: string; description?: string }> = []
      for (const [choice, description] of Object.entries(value.criteria)) {
        if (description !== null && typeof description !== "string")
          return { ok: false, error: `choice question '${name}' criteria must be strings or null` }
        choices.push({ value: choice, ...(typeof description === "string" ? { description } : {}) })
      }
      candidate = { name, type: "choice", instructions: value.instructions, choices }
    } else if (value.type === "score") {
      if (
        !Array.isArray(value.criteria) ||
        value.criteria.length === 0 ||
        !value.criteria.every((item) => typeof item === "string")
      )
        return { ok: false, error: `score question '${name}' must have a non-empty string criteria list` }
      candidate = {
        name,
        type: "score",
        instructions: value.instructions,
        levels: value.criteria.map((label) => ({ label: String(label) })),
      }
    } else {
      return { ok: false, error: `question '${name}' has an unsupported type` }
    }
    const decoded = decodeDecisionQuestion(candidate)
    if (Option.isNone(decoded)) return { ok: false, error: `question '${name}' is invalid` }
    questions.push(decoded.value)
  }
  return { ok: true, value: questions }
}

/** A System One state is JSON; the native decision API takes a JSON object or typed parts. */
export const decisionInput = (state: unknown): DecisionInput => {
  const value = state ?? {}
  if (isRecord(value)) return value as Record<string, typeof Schema.Json.Type>
  return [{ type: "json", value: value as typeof Schema.Json.Type }]
}

/** Converts the native decision API's typed answer list back to the System One keyed wire map. */
export const standardAnswers = (answers: ReadonlyArray<DecisionAnswer>) =>
  Object.fromEntries(
    answers.map((answer) => {
      if (answer.type === "predicate") return [answer.name, { type: "noul", noul: answer.probability }]
      if (answer.type === "choice")
        return [
          answer.name,
          {
            type: "choice",
            choice: String(answer.choice),
            probabilities: Object.fromEntries(
              answer.probabilities.map((item) => [String(item.value), item.probability]),
            ),
            confidence: answer.confidence,
          },
        ]
      if (answer.type === "score")
        return [
          answer.name,
          {
            type: "score",
            score: answer.score,
            probabilities: Object.fromEntries(
              answer.probabilities.map((item) => [String(item.value), item.probability]),
            ),
            confidence: answer.confidence,
          },
        ]
      return [answer.name, { type: "refusal", message: answer.message ?? answer.reason }]
    }),
  )

export interface ParsedDecisionEnvelope {
  readonly full: boolean
  /** Recognized, validated request fields passed to the executor. */
  readonly values: Readonly<Record<string, unknown>>
  /** Recognized fields eligible for a full echo; excludes control and identity. */
  readonly echo: Readonly<Record<string, unknown>>
}

export type DecisionEnvelopeResult =
  { readonly ok: true; readonly value: ParsedDecisionEnvelope } | { readonly ok: false; readonly error: string }

const decodeDecisionConfig = Schema.decodeUnknownOption(ConfigExperimental.Decision)

/** Validate known x-fields only on configured decision routes; unknown extensions stay forward-compatible. */
export const parseDecisionEnvelope = (body: Record<string, unknown>): DecisionEnvelopeResult => {
  const values: Record<string, unknown> = {}
  const stringArray = (key: string) =>
    !Object.hasOwn(body, key) || (Array.isArray(body[key]) && body[key].every((item) => typeof item === "string"))
  if (
    Object.hasOwn(body, "x-effort") &&
    (typeof body["x-effort"] !== "string" || !["low", "medium", "high"].includes(body["x-effort"]))
  )
    return { ok: false, error: "x-effort must be low, medium, or high" }
  if (!stringArray("x-lean-order")) return { ok: false, error: "x-lean-order must be an array of strings" }
  if (!stringArray("x-tags")) return { ok: false, error: "x-tags must be an array of strings" }
  if (Object.hasOwn(body, "x-clauses") && !Array.isArray(body["x-clauses"]))
    return { ok: false, error: "x-clauses must be an array" }
  for (const key of ["x-session", "x-decision-id"])
    if (Object.hasOwn(body, key) && typeof body[key] !== "string")
      return { ok: false, error: `${key} must be a string` }
  if (Object.hasOwn(body, "x-max-tries") && body["x-max-tries"] !== 1 && body["x-max-tries"] !== 2)
    return { ok: false, error: "x-max-tries must be 1 or 2" }
  if (Object.hasOwn(body, "x-envelope") && body["x-envelope"] !== "full")
    return { ok: false, error: 'x-envelope must be "full" when present' }
  if (Object.hasOwn(body, "x-default")) {
    const decoded = decodeDecisionConfig({ default: "validation-only", default_answers: body["x-default"] })
    if (Option.isNone(decoded)) return { ok: false, error: "x-default must map question IDs to typed decision seeds" }
  }
  for (const key of [
    "x-effort",
    "x-lean-order",
    "x-tags",
    "x-clauses",
    "x-session",
    "x-decision-id",
    "x-max-tries",
    "x-default",
  ])
    if (Object.hasOwn(body, key)) values[key] = body[key]
  const echo = Object.fromEntries(Object.entries(values).filter(([key]) => key !== "x-decision-id"))
  return { ok: true, value: { full: body["x-envelope"] === "full", values, echo } }
}

export interface ParsedSystemOneRequest {
  readonly model: string
  readonly modelLabel: string
  readonly state: unknown
  readonly questions: unknown
}

export type ParseSystemOneResult =
  { readonly ok: true; readonly value: ParsedSystemOneRequest } | { readonly ok: false; readonly error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The door's request validation: the body must be a JSON object (an
 * array body is a 400 and never reaches upstream — the ex-code#2938
 * guard class); state/questions default to {} when absent, exactly as
 * the door forwards them; a resolved model outside the Clef grammar is
 * refused with the door's own message before any upstream call.
 */
export const parseSystemOneRequest = (body: unknown): ParseSystemOneResult => {
  if (!isRecord(body)) return { ok: false, error: "Invalid JSON body: expected an object" }
  const model = resolveModel(body.model)
  if (!CLEF_MODEL_GRAMMAR.test(model))
    return {
      ok: false,
      error: `Refused model '${model}': only Clef-family models (@cf/cloudflare/clef*) are served by this proxy`,
    }
  return {
    ok: true,
    value: {
      model,
      modelLabel: typeof body.model === "string" && body.model ? body.model : model,
      state: body.state ?? {},
      questions: body.questions ?? {},
    },
  }
}

/**
 * D5-S04 (#20094): the pure decision-envelope strip. Removing a decision
 * `x-` envelope from a parsed System One request returns exactly the
 * standard request: only top-level keys whose names start with `x-` are
 * dropped; every non-x field and its nested values (including nested
 * `x-*` data inside `state` or `questions`) are preserved untouched.
 * The oracle is semantic equality after JSON parsing (the #9399
 * parsed-object decision), never raw-byte preservation, and the strip
 * is idempotent: strip(strip(body)) deep-equals strip(body).
 */
export const stripSystemOneEnvelope = (body: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(body).filter(([key]) => !key.startsWith("x-")))

/** The door's plain `{error}` envelope (NOT the OpenAI error shape —
 * systemone callers read `error` as a string; preserving that is the
 * no-contract-change rule for this family). */
export const errorBody = (message: string) => ({ error: message })

export const upstreamFailureBody = (details: unknown) => ({
  error: "Cloudflare Workers AI Clef execution failed",
  details,
})

/** The door's success shape: the upstream `result.answers` verbatim,
 * nothing added (no model/usage/id fields — Jev clients read only
 * `answers`, and adding fields would still be a visible diff). */
export const answersBody = (answers: unknown) => ({ answers })

// ------------------------------------------------------------ credentials

export interface Credentials {
  readonly accountId: string
  readonly gatewayId: string
  readonly token: string
}

const readConfigFileSync = (filename: string, fallback = ""): string => {
  try {
    // $HOME first, like the door's spawn environment: os.homedir()
    // caches the process-start home, which would miss a rotated home
    // in long-lived embeddings of the server.
    const home = process.env.HOME ?? os.homedir()
    return fs.readFileSync(path.join(home, ".config", "cloudflare", filename), "utf8").trim()
  } catch {
    return fallback
  }
}

/** The door's credential resolution, same sources, same precedence,
 * same fallbacks (Gate 1: read-in-place). The account fallback is the
 * door source's own hardcoded value. */
export const resolveCredentials = (authHeader: string | undefined): Credentials => {
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID || readConfigFileSync("account-id", "234b866b99ce2b142d7963d8d139cbfa")
  const gatewayId = process.env.CLOUDFLARE_GATEWAY_ID || readConfigFileSync("gateway-id", "opencode-gateway")
  let token = ""
  if (authHeader && authHeader.startsWith("Bearer ")) token = authHeader.slice("Bearer ".length).trim()
  if (!token) token = process.env.CLOUDFLARE_API_TOKEN || readConfigFileSync("ai-inference-token")
  return { accountId, gatewayId, token }
}

// ------------------------------------------------------------ service

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("SystemOne.UnavailableError", {
  message: Schema.String,
  /** HTTP status the handler answers with (the door's status rules). */
  status: Schema.Number,
  /** Wire body the handler answers with, in the door's envelope. */
  body: Schema.Unknown,
}) {}

export type Error = UnavailableError

export interface EvaluateInput {
  readonly model: string
  readonly state: unknown
  readonly questions: unknown
  readonly authHeader?: string
}

export interface EvaluateResult {
  readonly answers: unknown
}

export interface DecisionExecutorInput {
  readonly model: string
  readonly state: unknown
  readonly questions: unknown
  readonly envelope: Readonly<Record<string, unknown>>
}

export interface DecisionExecutorResult {
  readonly model: string
  readonly answers: unknown
  readonly usage?: unknown
  readonly decisionId: string
  readonly finalLeg: string
  readonly pool: string
}

export interface DecisionExecutor {
  readonly run: (input: DecisionExecutorInput) => Effect.Effect<DecisionExecutorResult, UnavailableError>
}

export interface Interface {
  readonly evaluate: (input: EvaluateInput) => Effect.Effect<EvaluateResult, Error>
  readonly decisionExecutor: DecisionExecutor
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SystemOne") {}

/** Test seam, mirroring the door's CLEF_PROXY_GATEWAY_BASE (#692 in the
 * door): point the gateway base at a stub upstream; the URL shape after
 * the base is unchanged. */
export const GATEWAY_BASE_ENV = "OPENCODE_SYSTEMONE_GATEWAY_BASE"
export const DEFAULT_GATEWAY_BASE = "https://gateway.ai.cloudflare.com/v1"

/** The door's single deadline covering the upstream fetch AND the
 * response-body read (30s; the door's env override is honored under
 * its own name so a fleet-wide setting keeps working). */
/** The named ceiling for the env override (#1477): the deadline covers one
 * fetch plus its body read, so no legitimate setting runs to minutes, let
 * alone the unbounded values the bare conversion used to accept (up to
 * Number.MAX_SAFE_INTEGER, which silently removed the deadline). */
export const MAX_DATA_PATH_TIMEOUT_MS = 300_000

export const dataPathTimeoutMs = () =>
  timeoutMs(Number(process.env.CLEF_PROXY_DATA_PATH_TIMEOUT_MS), {
    fallback: 30_000,
    max: MAX_DATA_PATH_TIMEOUT_MS,
  })

const maxResponseBytes = 5 * 1024 * 1024

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient

    const evaluate: Interface["evaluate"] = (input) =>
      Effect.gen(function* () {
        const startedAt = Date.now()
        const observed = ModelRouteLog.observer({
          routeID: "",
          providerID: "cloudflare-ai-gateway",
          modelID: input.model,
          startedAt,
        })
        const fail = (status: number, body: unknown, message: string, outcome: "failure" | "timeout" = "failure") => {
          observed.done(outcome, { failure: new Error(message), outputStarted: false })
          return new UnavailableError({ message, status, body })
        }
        const credentials = resolveCredentials(input.authHeader)
        if (!credentials.token)
          return yield* fail(
            401,
            errorBody("Missing Cloudflare AI inference API token"),
            "Missing Cloudflare AI inference API token",
          )
        const gatewayBase = (process.env[GATEWAY_BASE_ENV] ?? DEFAULT_GATEWAY_BASE).replace(/\/+$/, "")
        const url = `${gatewayBase}/${credentials.accountId}/${credentials.gatewayId}/workers-ai/run/${input.model}`
        const result = yield* Effect.result(
          Effect.gen(function* () {
            const request = HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyJsonUnsafe({ state: input.state, questions: input.questions }),
              HttpClientRequest.bearerToken(credentials.token),
            )
            const response = yield* http.execute(request)
            const raw = yield* Effect.scoped(
              collectBoundedResponseBody(
                response,
                maxResponseBytes,
                () => new Error("systemone response exceeded the size bound"),
              ),
            )
            let data: unknown = null
            try {
              data = JSON.parse(raw.toString("utf8"))
            } catch {
              data = null
            }
            return { status: response.status, data }
          }).pipe(
            Effect.timeoutOrElse({
              duration: dataPathTimeoutMs(),
              orElse: () => Effect.fail(new Error("systemone data path timed out")),
            }),
          ),
        )
        if (result._tag === "Failure") {
          const message = result.failure instanceof Error ? result.failure.message : String(result.failure)
          if (message === "systemone data path timed out") {
            return yield* fail(
              504,
              errorBody("Cloudflare Workers AI Clef request timed out"),
              "Cloudflare Workers AI Clef request timed out",
              "timeout",
            )
          }
          return yield* fail(500, errorBody(message || "Internal proxy error"), message || "Internal proxy error")
        }
        const { status, data } = result.success
        const record = isRecord(data) ? data : null
        const upstreamResult = record && isRecord(record.result) ? record.result : null
        if (status >= 200 && status < 300 && record?.success && upstreamResult?.answers) {
          observed.done("success", {
            outputStarted: true,
            firstOutputAt: Date.now(),
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          })
          return { answers: upstreamResult.answers }
        }
        const answerStatus = status >= 400 ? status : 502
        return yield* fail(answerStatus, upstreamFailureBody(data), "Cloudflare Workers AI Clef execution failed")
      })

    return Service.of({
      evaluate,
      decisionExecutor: {
        run: () =>
          Effect.fail(
            new UnavailableError({
              message: "Decision executor is not configured",
              status: 503,
              body: errorBody("Decision executor is not configured"),
            }),
          ),
      },
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [httpClient] })
