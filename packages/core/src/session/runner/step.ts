export * as SessionStep from "./step.js"

import {
  AI,
  AIError,
  ContentPolicyError,
  InvalidProviderOutputError,
  TransportError,
  type LLMRequest,
  type StreamEvent,
  type ToolCall,
} from "@opencode/ai/effect"
import { Api } from "@opencode/ai/internal"
import type { Agent } from "@opencode/schema/agent"
import {
  Cause,
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Scope,
  Stream,
} from "effect"
import { SessionError } from "@opencode/schema/session-error"
import { Bus } from "../../bus.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { Snapshot } from "../../snapshot.js"
import { FSUtil } from "@opencode/util/fs-util"
import { join } from "node:path"
import { PlanSuggestions } from "../plan-suggestions.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { QuestionTool } from "../../tool/plugin/question.js"
import { StepFailedError } from "../error.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionSchema } from "../schema.js"
import { toSessionError } from "../to-session-error.js"
import { SessionUsage } from "../usage.js"
import { Location } from "../../location.js"
import { ModelRoute } from "../../model-route.js"
import { ModelRouteAutonomy } from "../../model-route-autonomy.js"
import { ModelRouteLimits } from "../../model-route-limits.js"
import { ModelRouteLog } from "../../model-route-log.js"
import { SessionRunnerModel } from "./model.js"
import { SessionMembershipGate } from "./membership-gate.js"
import { createStreamEventPublisher } from "./publish-stream-event.js"
import { SessionHedge } from "./hedge.js"
import { SessionRunnerRenderCard } from "./render-card.js"
import { SessionRunnerRenderWiring } from "./render-wiring.js"
import { SessionRunnerRetry } from "./retry.js"
import { materializeToolResult } from "./tool-result-content.js"

export type Outcome = Data.TaggedEnum<{
  Completed: { readonly needsContinuation: boolean }
  Retry: {
    readonly error: SessionError.Error
    readonly decision: SessionRunnerRetry.Decision
    readonly freshAssistant?: boolean
  }
  Failover: { readonly model: SessionRunnerModel.Resolved; readonly error: SessionError.Error }
  /** A routed attempt failed after its output started and no further request was granted: the
   * turn continues in a new reply on the route's next member, which is already resolved. */
  ContinueOn: { readonly model: SessionRunnerModel.Resolved; readonly error: SessionError.Error }
  RecoverFull: {}
  Compacted: {}
  /** The step hit a quota wall with the failover walk exhausted and the host
   * render tool present (#2384 slice 3): the runner ends the step here and
   * directs the next step to render the quota fallback card, instead of the
   * turn dying on the bare error. */
  QuotaWall: { readonly wall: SessionRunnerRenderCard.QuotaWall; readonly error: SessionError.Error }
  RequireSignature: {}
  OutputLimit: { readonly needsContinuation: boolean }
}>
export const Outcome = Data.taggedEnum<Outcome>()

/** The attempt that started a response continued after an output token limit, and which chunk this request is. */
export type ContinuationLink = { readonly of: SessionMessage.ID; readonly index: number }

interface Input {
  readonly isLocationClosed: () => boolean
  /** Why the execution is being interrupted, once it is: `"user"` when someone stopped it. */
  readonly interruption?: () => "user" | "shutdown" | undefined
  /** Records that the step is about to stop the execution itself, so it settles as that stop rather than teardown. */
  readonly stopReason?: (reason: "user") => Effect.Effect<void>
  /** Whether this server is handing its process daemon over to the next one (see `PersistentPty.handoffPrepared`). */
  readonly handoffPrepared?: () => boolean
  readonly sessionID: SessionSchema.ID
  readonly assistantMessageID: SessionMessage.ID
  /** Set when this request continues a response that hit the output token limit: the assistant message of the
   * attempt that started the response, and this chunk's index (1 for the first continuation). */
  readonly continuation?: ContinuationLink
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  /** The step's advertised tool names, for host-tool detection (#2384): the
   * render-card wiring engages only when `openchamber_render` is among them,
   * and is inert — behavior byte-identical — when it is absent. */
  readonly toolNames?: ReadonlyArray<string>
  /** The membership account the attempt's model draws from (#2253), when its provider
   * declares caps: the gate meters the start before any request goes out. Kept off
   * `model` so failover swaps of the resolved model cannot lose or duplicate it —
   * the attempt re-reads it from each model it actually runs. */
  readonly membership?: { readonly providerID: string; readonly canonical?: string }
  /** Prompt-size estimate for budget accounting when a hedge is cancelled before provider usage arrives. */
  readonly estimatedInputTokens?: number
  readonly prepared: Omit<SessionModelRequest.Prepared, "event">
  /** Shared by all requests in a routed step, including hedges and retries after a model switch. */
  readonly routeBudget?: SessionRunnerRetry.RouteBudget
  /** Set when this attempt runs because an earlier one in the step scheduled a retry. */
  readonly retryAttempt?: number
  readonly retry: (
    cause: AIError,
    error: SessionError.Error,
    retry: boolean,
  ) => Effect.Effect<{ readonly retry: false } | SessionRunnerRetry.Decision>
  readonly recoverContinuation: boolean
  /** Prepares the same request for another target of the route, so a slow attempt can be hedged. */
  readonly prepareFor?: (
    model: SessionRunnerModel.Resolved,
  ) => Effect.Effect<Omit<SessionModelRequest.Prepared, "event">>
  /** A tool whose successful call ends this turn without another model step. */
  readonly endsTurnTool?: string
  /** The runner owns compaction policy; the attempt invokes it only before durable output. */
  readonly recoverOverflow: Effect.Effect<boolean>
  /** Records that the route rejects empty thinking signatures, so the retry drops unsigned thinking. */
  readonly recoverSignature: Effect.Effect<boolean>
}

type Attempt = (input: Input) => Effect.Effect<Outcome, AIError | StepFailedError, Scope.Scope>

/** Failed attempts per assistant message and target, so a route can retry a target before failing over. */
const failedAttempts = new Map<string, number>()
export const FAILED_ATTEMPT_LIMIT = 1_000

/** Notes one more failed attempt for the key and returns how many there now are. Oldest keys are
 * dropped so abandoned turns cannot grow the map without bound. */
export const countFailedAttempt = (key: string) => {
  const count = (failedAttempts.get(key) ?? 0) + 1
  failedAttempts.set(key, count)
  while (failedAttempts.size > FAILED_ATTEMPT_LIMIT) failedAttempts.delete(failedAttempts.keys().next().value!)
  return count
}

export const failedAttemptCount = (key?: string) =>
  key === undefined ? failedAttempts.size : (failedAttempts.get(key) ?? 0)

export const clearFailedAttempt = (key: string) => failedAttempts.delete(key)

/** The longest in-lane wait a wall-class failure (rate limit / quota) may sleep
 * before the step ends instead (#12228): the retry schedule's own gaps never
 * exceed ten seconds, so a granted wait past this bound is the wall's own
 * statement — a stated retry-after or reset, or a last-resort seat's recheck
 * instant — not a retry gap. Sleeping it out inside the step loop is the
 * #10085 freeze: the session sits at "retry attempt 2" for up to fifteen
 * minutes, holding its lane against a door that has already said when it
 * recovers. A wait at or under the bound stays a pause and keeps the retry. */
export const WALL_ENDING_MIN_DELAY_MS = 60_000

/** Consecutive no-message completions per session and target (#1903): a provider that keeps
 * answering with a few tokens and no message at all would otherwise loop a session forever,
 * every attempt recorded as a success. The bound is small on purpose: each empty attempt is a
 * full-context request, and a single empty completion followed by a productive one never trips
 * it — the streak resets on any completion that produced something. */
export const EMPTY_COMPLETION_LIMIT = 3

/** The output-token ceiling of a no-message completion (#1903): the incident's stall burned 4
 * output tokens per attempt. A content-free finish reporting more than this is a different
 * anomaly, and one reporting no usage at all (zero output tokens) reads as the clean stop this
 * codebase's own test vocabulary models — neither counts toward the streak. */
export const EMPTY_COMPLETION_MAX_OUTPUT_TOKENS = 16
const emptyCompletions = new Map<string, number>()

/** Notes one more no-message completion for the key and returns the streak length. */
export const countEmptyCompletion = (key: string) => {
  const count = (emptyCompletions.get(key) ?? 0) + 1
  emptyCompletions.set(key, count)
  while (emptyCompletions.size > FAILED_ATTEMPT_LIMIT) emptyCompletions.delete(emptyCompletions.keys().next().value!)
  return count
}

export const emptyCompletionCount = (key?: string) =>
  key === undefined ? emptyCompletions.size : (emptyCompletions.get(key) ?? 0)

export const clearEmptyCompletions = (key: string) => emptyCompletions.delete(key)

/** Assistant messages that already ran a hedge race, so a retry of the winner does not race again. */
const hedgedMessages = new Set<string>()
export const HEDGED_MESSAGE_LIMIT = 1_000

const markHedged = (messageID: string) => {
  hedgedMessages.delete(messageID)
  hedgedMessages.add(messageID)
  while (hedgedMessages.size > HEDGED_MESSAGE_LIMIT) hedgedMessages.delete(hedgedMessages.values().next().value!)
}

const wasHedged = (messageID: string) => hedgedMessages.has(messageID)

/**
 * Reads the rate-limit headers of a request's response as soon as the provider answers, so what a
 * successful request said about its quota is kept as well as what a failed one did. Each snapshot is
 * handed to the routing state immediately: a spent window holds the target back for the next turn.
 */
;("") /** Reads a response's rate-limit headers as it arrives, and a rejection's own headers too. Kept
 * as the step's name for it so existing callers and tests keep working; the implementation is the
 * shared observer from `ModelRouteLog`, which handles both `onResponse` and `onRejected`. */
;("") /** Reads a response's rate-limit headers as it arrives, and a rejection's own headers too. Kept
 * as the step's name for it so existing callers and tests keep working; the implementation is the
 * shared observer from `ModelRouteLog`, which handles both `onResponse` and `onRejected`. */
export const captureRateLimit = (target: ModelRoute.Target, credentialID?: string) => {
  const capture: { snapshot?: ModelRouteLimits.Snapshot } = {}
  const seen = ModelRouteLog.observeRateLimits((snapshot) => {
    capture.snapshot = snapshot
    ModelRoute.observeRateLimit(target, snapshot, Date.now(), credentialID)
  })
  return { capture, options: seen.options }
}

/** Text that states a quota window (or a credit balance) is spent, as opposed to a
 * momentary rate limit: providers that report exhaustion without a quota tag (Antigravity's
 * "Individual quota reached") must land in the same class as a `QuotaExceeded` tag, or the
 * identical condition benches two different ways depending on the door (#1806). Deliberately
 * narrower than `exhaustionText` below: that one only opens the quota-failure gate path,
 * while this one decides the bench class, so plain rate-limit phrasing stays out. */
const quotaText =
  /individual quota|quota (?:exhausted|reached|exceeded)|insufficient credits|insufficient balance|insufficient funds|out of credits|usage limit (?:exceeded|reached)|reached your (?:usage|quota|plan) limit/i

/** Text that states a permanent plan/tier refusal (code#10128): the provider says the
 * account's plan does not entitle this model — a model named as outside the plan, a
 * tier stated to have ended, a model the plan does not include, a model gated behind
 * a higher plan. Affirmative wording only, like quotaText: an unrecognized refusal
 * stays a plain authentication failure and keeps the auth bench's terms. */
const planWallText =
  /model[_\s]?not[_\s]?in[_\s]?plan|tier has ended|not (?:included|available) in (?:your|the|this) (?:current )?plan|plan does not (?:yet )?include|not (?:a )?part of your (?:current )?plan|requires? (?:a |an )?(?:higher|upgraded|paid) (?:plan|tier)/i

/** Transport OS codes that prove a request never reached a provider API: the name did not
 * resolve, or nothing listened at the far end (a dead local service or proxy). Those are
 * path failures — the fleet's DNS, a local proxy, the server itself — not provider health,
 * so they take the infra hold instead of a bench (#1828). Ambiguous codes (resets, generic
 * timeouts) stay on the ordinary network path: they can be the provider's own doing. */
const INFRA_TRANSPORT_CODES: ReadonlySet<string> = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"])

/** Cooldown input from a provider error: a stated retry-after, an exhausted quota, or an
 * authentication refusal (the `Authentication` tag, an HTTP 401/403, or the org-disabled
 * refusal shape), which cannot heal by itself and so takes the long first bench. A quota
 * stated only in the error text classifies as quota too, with the stated reset bound to the
 * bench; a transport path failure classifies as infra. A permanent plan/tier refusal stated
 * in the text (a tier ended, a model outside the plan) classifies as a plan wall instead:
 * the router benches the leaf as a wall, not as a credential failure. */
export const failureHint = (failure: AIError): ModelRoute.FailureHint => {
  const reason = failure.reason as {
    _tag: string
    retryAfterMs?: number
    rateLimit?: ModelRouteLimits.Details
    http?: { status?: number }
    code?: string
    message?: string
    body?: string
  }
  // The client's own timeout text says how long we waited, not when the provider said to retry:
  // it must not become a rate-limit hint (#1551). A provider-stated wait in any other shape survives.
  const clientTimeoutMessage =
    reason._tag === "Transport" && reason.code === "Timeout" && reason.message?.startsWith("No response output within ")
  const text = `${reason.message ?? ""} ${reason.body ?? ""}`
  const quota = reason._tag === "QuotaExceeded" || quotaText.test(text)
  const tierLimit = reason.code === "tier_limit_exceeded" || TIER_LIMIT_TEXT.test(text)
  // A permanent plan/tier refusal (code#10128) is neither quota nor plain auth: no
  // window rolls and no balance refills, so the quota class — whose tag also earns
  // the increase-only balance hold in quotaFailureClassification — would wall the
  // leaf past the plan change that actually frees it; and the credential may be
  // perfectly valid for the account's other models, so the auth class's per-effort
  // bench understates it. Transport and timeout answers are excluded outright: a
  // path failure never hard-benches, whatever text it happens to carry.
  const planWall = reason._tag !== "Transport" && reason._tag !== "Timeout" && planWallText.test(text)
  // Extraction reads the same combined text classification reads, in the same
  // message-then-body order: a reset stated only in the raw body must bind to
  // the bench exactly as one stated in the message does (#2108). Reading
  // `message ?? body` instead would discard the body whenever a message
  // exists, even when the message states no reset at all.
  const quotaResetAtMs = quota ? ModelRouteLimits.resetAtFromMessage(text, Date.now()) : undefined
  // A rate-limit failure's headers may state the wall's reset without stating
  // a retry-after (the reset headers the executor parses into the rate-limit
  // details, #12228): the reset is the same statement in absolute form, so it
  // feeds the retry-after below — bench() believes a stated retry-after
  // as-is, which benches the door until its reset on the first failure
  // instead of the short ladder a bare 429 earns until its failures prove
  // sustained. A stated retry-after header still wins: it is the more
  // direct instruction.
  const hintNow = Date.now()
  const rateLimitSnapshot =
    reason._tag === "RateLimit" && reason.rateLimit
      ? ModelRouteLimits.snapshot(reason.rateLimit, hintNow)
      : undefined
  const rateLimitResetAtMs = rateLimitSnapshot
    ? ModelRouteLimits.statedResetAt(rateLimitSnapshot, hintNow)
    : undefined
  return {
    retryAfterMs:
      reason.retryAfterMs ??
      reason.rateLimit?.retryAfterMs ??
      (rateLimitResetAtMs !== undefined ? Math.max(0, rateLimitResetAtMs - hintNow) : undefined) ??
      (clientTimeoutMessage ? undefined : ModelRouteLimits.retryHintFromMessage(text, Date.now())),
    quota,
    // The rate-limit class itself, stated wait or not: bench() counts these, and
    // a run of them with no success between classifies the bench up (model-route).
    rateLimit: reason._tag === "RateLimit",
    // Optional hint fields are omitted when unset, never present-but-undefined — the
    // same convention the route policy follows.
    ...(quotaResetAtMs !== undefined ? { quotaResetAtMs } : {}),
    ...(tierLimit ? { tierLimit: true } : {}),
    ...(planWall ? { planWall: true } : {}),
    ...(reason._tag === "Transport" &&
    reason.http === undefined &&
    !clientTimeoutMessage &&
    INFRA_TRANSPORT_CODES.has(reason.code ?? "")
      ? { infra: true }
      : {}),
    auth:
      reason._tag === "Authentication" ||
      reason.http?.status === 401 ||
      reason.http?.status === 403 ||
      /organization has disabled/i.test(text),
    network: reason._tag === "Transport" && reason.http === undefined && !clientTimeoutMessage,
  }
}

/** A provider that says it is rate limited or out of quota: moving on beats waiting on the same target. */
const isRateLimited = (failure: AIError) =>
  failure.reason._tag === "RateLimit" ||
  failure.reason._tag === "QuotaExceeded" ||
  failureHint(failure).retryAfterMs !== undefined

/**
 * A failure the credential switch may answer (#6): the provider refused on quota grounds — the
 * `QuotaExceeded` tag, or an HTTP 429 the provider classified as a rate limit. Anything else
 * (transport, unknown, a plain error after dispatch) has unknowable billing state and never
 * triggers a same-request re-issue on another credential.
 */
export const isQuotaFailure = (failure: AIError) => {
  if (failure.reason._tag === "QuotaExceeded") return true
  const reason = failure.reason as { _tag: string; http?: { status?: number } }
  return reason._tag === "RateLimit" && reason.http?.status === 429
}

/** Text reporting that some limit is spent. Broad on purpose: it only opens the quota-failure
 * path (a timed gate); it does NOT by itself prove a balance was exhausted (#1380). */
const exhaustionText = /insufficient credits|quota exhausted|usage limit exceeded|reached your .* limit/i

/** Text that explicitly reports credits/a balance spent — the only text (besides the
 * `QuotaExceeded` tag) that may classify a failure as balance exhaustion. Generic limit
 * wording ("reached your rate limit", "usage limit exceeded", "quota exhausted") is a
 * window/rate statement, not a balance statement (#1380). */
const balanceExhaustionText =
  /insufficient credits|insufficient balance|insufficient funds|out of credits|credits? exhausted|balance exhausted|credit balance is too low|no credits (?:left|remaining)/i

/**
 * How a quota-path failure gates its pool (#1014, #1380): "balance-exhaustion" may install
 * an increase-only balance hold with no expiry, so it requires a `QuotaExceeded` tag or
 * explicitly credit/balance-specific text. A failure that only matches the broad
 * exhaustion wording — a plain HTTP 429 rate limit, say — classifies as "rate-limit" and
 * keeps its timed recovery even when the pool's last snapshot was balance-shaped.
 * Returns undefined when the failure does not enter the quota-failure path at all.
 */
export const quotaFailureClassification = (failure: AIError): "balance-exhaustion" | "rate-limit" | undefined => {
  // A content-policy rejection is not a quota event, however its text is worded: policy
  // wording must never gate a pool through the broad exhaustion heuristics (#1084).
  if (failure.reason._tag === "ContentPolicy") return undefined
  const reason = failure.reason as { _tag?: string; message?: string; body?: string }
  const text = `${reason.message ?? ""} ${reason.body ?? ""}`
  if (!isQuotaFailure(failure) && !exhaustionText.test(text) && !balanceExhaustionText.test(text)) return undefined
  return reason._tag === "QuotaExceeded" || balanceExhaustionText.test(text) ? "balance-exhaustion" : "rate-limit"
}

const TOOLS_INTERRUPTED = { type: "aborted", message: "Tool execution interrupted" } as const
const STEP_INTERRUPTED = { type: "aborted", message: "Step interrupted" } as const
const RESULT_MISSING = { type: "tool.result-missing", message: "Provider did not return a tool result" } as const

/** Captures Location-scoped dependencies without introducing another service or execution loop. */
export const make = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const fileAccess = yield* FileAccess.Service
  const llm = yield* AI.Service
  const snapshots = yield* Snapshot.Service
  const location = yield* Effect.serviceOption(Location.Service)
  const locationDirectory = Option.match(location, {
    onNone: () => undefined,
    onSome: (value) => value.directory as string,
  })
  // FSUtil is read from the ambient context WITHOUT adding a layer requirement
  // to SessionStep.make (compositions enumerate this environment, and the
  // FileAccess layer already brings FSUtil wherever it is present): when no FS
  // is in context, the plan-suggestion hook below simply yields no notices.
  const fs = yield* Effect.contextWith((context: Context.Context<never>) =>
    Effect.succeed(Context.getOption(context as Context.Context<FSUtil.Service>, FSUtil.Service)),
  )
  const toolOutput = yield* ToolOutput.Service

  /** Post-turn ExecutionPlan suggestions (issue #10): when a turn finishes with
   * file changes, read the active plans from the Project Knowledge plans
   * directory and compute the notice lines carried on Step.Ended. Suggest-first
   * (ruling Q3): this only ever reads plans — it never writes them — and any
   * failure (no plans directory, no FS service, diff unavailable) yields no
   * notices; suggestions must never fail a turn. */
  const planNotices = Effect.fnUntraced(function* (input: { readonly from?: Snapshot.ID; readonly to?: Snapshot.ID }) {
    if (!locationDirectory || Option.isNone(fs) || !input.from || !input.to) return undefined
    const directory = join(locationDirectory, PlanSuggestions.PLANS_RELATIVE_DIRECTORY)
    const entries = yield* fs.value.readDirectoryEntries(directory)
    const markdowns = yield* Effect.forEach(
      entries.filter((entry) => entry.type === "File" && entry.name.endsWith(".md")),
      (entry) => fs.value.readFileStringSafe(join(directory, entry.name)),
      { concurrency: 4 },
    )
    const plans = markdowns.filter((markdown): markdown is string => markdown !== undefined)
    if (plans.length === 0) return undefined
    const diffs = yield* snapshots.diff({ from: input.from, to: input.to })
    const notices = PlanSuggestions.planNoticesForTurn(plans, diffs)
    return notices.length > 0 ? notices : undefined
  })

  /** Whether another target can take this request now: the route's next fallback, resolved the way a
   * hedge explores it — speculatively, from this resolution's state, so the failover that may follow
   * still resolves it itself. A resolution not used hands its bench probe claim back (#1478). A
   * resolution that fails counts as nowhere to move. */
  const canMoveOn = (input: Input) => {
    const routing = input.model.routing
    if (!routing) return Effect.succeed(false)
    return routing.fallback().pipe(
      Effect.map((next) => {
        SessionRunnerModel.releaseProbe(next)
        return next !== undefined
      }),
      Effect.orElseSucceed(() => false),
    )
  }

  const request = (input: Input, rateLimit: ReturnType<typeof captureRateLimit>, onStart?: () => void) => {
    const state: { admitted: boolean; expired: boolean; finish?: Extract<StreamEvent, { type: "finish" }> } = {
      admitted: !input.routeBudget,
      expired: false,
    }
    const stream = Stream.suspend(() => {
      onStart?.()
      return llm.stream(input.prepared.request, rateLimit.options(input.prepared.options)).pipe(
        Stream.tap((event) =>
          event.type === "finish"
            ? Effect.sync(() => {
                state.finish = event
              })
            : Effect.void,
        ),
      )
    })
    return { state, stream: input.routeBudget?.stream(stream, state) ?? stream }
  }

  const run = Effect.fn("SessionStep.run")(function* (
    input: Input,
    /** Events already being produced for this attempt, from a hedge race. */
    raced?: {
      readonly stream: Stream.Stream<StreamEvent, AIError>
      readonly state: ReturnType<typeof request>["state"]
      readonly startedAt: number
      readonly outputAt?: number
      readonly rateLimit?: ReturnType<typeof captureRateLimit>
    },
  ) {
    // The start snapshot only has to exist before local tools run, which cannot happen before Step.Started,
    // so it is captured while the provider request is in flight instead of delaying it.
    const pendingStartSnapshot = yield* snapshots.capture().pipe(Effect.forkScoped)
    const started = yield* Clock.currentTimeMillis
    const rateLimit = raced?.rateLimit ?? captureRateLimit(input.model.ref, input.model.routing?.credentialID)
    const requestStarted = raced?.startedAt ?? performance.now()
    const wallStarted = Date.now() - (performance.now() - requestStarted)
    const firstOutput = yield* Deferred.make<void>()
    const modelAttributes = {
      "gen_ai.provider.name": input.model.ref.providerID,
      "gen_ai.request.model": input.model.ref.id,
    }
    yield* Effect.annotateCurrentSpan({
      ...modelAttributes,
      "gen_ai.agent.name": input.agent,
      ...(input.retryAttempt === undefined ? {} : { "opencode.retry.attempt": input.retryAttempt }),
    })
    const providerMetadataKey = Api.record(input.model.model.api).metadataKey ?? input.model.model.provider
    const publisher = createStreamEventPublisher(bus, {
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      agent: input.agent,
      model: input.model.ref,
      providerMetadataKey,
      pendingSnapshot: Fiber.join(pendingStartSnapshot),
      started,
    })
    let endsTurn = false
    const toolRuns: Array<{
      readonly call: ToolCall
      readonly fiber: Fiber.Fiber<void, Permission.DeclinedError | QuestionTool.CancelledError>
      readonly cancel: Cancel
    }> = []
    const interruptTools = Effect.suspend(() => Fiber.interruptAll(toolRuns.map((run) => run.fiber)))
    // Render-card wiring (#2384): engaged only when the host render tool is
    // in this step's tool set. A real render result is the user's submitted
    // answer: parse it and apply it through the plan store as the tool
    // completes, so the choice is durable before the turn moves on. A
    // malformed store or result must never break the step — the seam's
    // parser already answers `none` for anything unrecognized, and store
    // failures are ignored here for the same reason.
    const renderToolPresent = SessionRunnerRenderCard.hasRenderTool(input.toolNames ?? [])
    const applyRenderToolResult = (
      call: ToolCall,
      content: ReadonlyArray<{ readonly type: string; readonly text?: string }>,
    ) =>
      !renderToolPresent || call.name !== SessionRunnerRenderCard.RENDER_TOOL_NAME
        ? Effect.void
        : Effect.ignore(
            Effect.try(() =>
              SessionRunnerRenderWiring.applyToolResult({
                sessionID: input.sessionID,
                result: content
                  .filter((item) => item.type === "text")
                  .map((item) => item.text ?? "")
                  .join(""),
              }),
            ),
          )
    // A user's stop asks each tool awaiting `cancel` to stop and settle its own call, and interrupts every other
    // tool. A tool that does not settle in time is interrupted too. Teardown interrupts every tool.
    const stopTools = Effect.suspend(() => {
      // A reloaded Location still serves the steps that borrow it, so its tools can stop on their own too.
      const user = input.interruption?.() === "user"
      const immediate = toolRuns.flatMap((run) => (user && run.cancel.trigger() ? [] : [run.fiber]))
      return Fiber.interruptAll(immediate).pipe(
        Effect.andThen(Fiber.awaitAll(toolRuns.map((run) => run.fiber)).pipe(Effect.timeoutOption(COOPERATIVE_STOP))),
        Effect.flatMap((settled) => (Option.isSome(settled) ? Effect.void : interruptTools)),
      )
    })
    const executeTool = (call: ToolCall, cancel: Cancel) => {
      if (input.prepared.request.toolChoice?.type === "none")
        return new Tool.Error({ message: "Tools are disabled after the maximum agent steps" })
      return input.prepared
        .executeTool({
          sessionID: input.sessionID,
          agent: input.agent,
          messageID: input.assistantMessageID,
          call,
          progress: (update) => publisher.progress(call.id, update),
          cancel: cancel.effect,
          handoff: () => input.interruption?.() !== "user" && input.handoffPrepared?.() === true,
        })
        .pipe(
          Effect.flatMap((result) =>
            materializeToolResult(
              result.content,
              {
                sessionID: input.sessionID,
                agent: input.agent,
                messageID: input.assistantMessageID,
                id: Tool.CallID.make(call.id),
              },
              fileAccess.authorizeRead,
            ).pipe(Effect.map((content) => ({ ...result, content }))),
          ),
          Effect.tap((result) => applyRenderToolResult(call, result.content)),
        )
    }

    // Provider and tool fibers retain per-source order without a shared writer queue.
    // A local execution starts only after its Tool.Called publication completes.
    let firstOutputAt = raced?.outputAt
    if (firstOutputAt !== undefined) yield* Deferred.succeed(firstOutput, undefined)
    // Read to the end, not just the finish event, so the next request can reuse this response.
    // The span covers only the provider stream, so model time separates from tools, which run in this consumer.
    const provider = raced ?? request(input, rateLimit)
    const providerStream = provider.stream.pipe(
      Stream.withSpan("LLM.stream", { attributes: modelAttributes }),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (publisher.record().providerFailed) return
          // Wait here, where cancellation still works, rather than inside the uninterruptible publish.
          if (!publisher.hasStarted()) yield* Fiber.join(pendingStartSnapshot)
          const outputAlreadyStarted = publisher.record().outputStarted
          const receivedAt = performance.now()
          yield* publisher.publish(event)
          if (!outputAlreadyStarted && publisher.record().outputStarted && firstOutputAt === undefined) {
            firstOutputAt = receivedAt
            yield* Deferred.succeed(firstOutput, undefined)
          }
          if (event.type !== "tool-call" || event.providerExecuted) return
          const cancel = makeCancel()
          toolRuns.push({
            call: event,
            cancel,
            fiber: yield* Effect.uninterruptibleMask((restore) =>
              restore(executeTool(event, cancel)).pipe(
                Effect.flatMap(toolOutput.truncate),
                Effect.flatMap((outcome) => {
                  if (input.endsTurnTool !== undefined && event.name === input.endsTurnTool) endsTurn = true
                  return publisher.toolExecution(event.id, event.name, outcome)
                }),
                Effect.catchTag("Tool.Error", (error) =>
                  publisher.failTool(event.id, toSessionError(error), error.metadata).pipe(Effect.asVoid),
                ),
              ),
            ).pipe(Effect.forkScoped),
          })
        }),
      ),
      Effect.ensuring(publisher.flush()),
    )

    // Keep the final tool and Step events uninterruptible, even when the work itself is cancelled.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const firstTokenTimeout = input.model.routing?.policy.firstTokenTimeoutMs
        let stream: Exit.Exit<void, AIError>
        if (typeof firstTokenTimeout !== "number" || raced?.outputAt !== undefined) {
          // Keep the established execution and interruption path unchanged for ordinary models
          // and routes that explicitly disable the first-output deadline.
          stream = yield* restore(providerStream).pipe(Effect.exit)
        } else {
          const streamFiber = yield* Effect.forkScoped(Effect.exit(restore(providerStream)))
          // True when `deadlineMs` (from the request's start; false for none) passes before the first
          // output or the end of the stream.
          const silentUntil = (deadlineMs: number | false) =>
            restore(
              Effect.raceFirst(
                Deferred.await(firstOutput).pipe(Effect.as(false)),
                deadlineMs === false
                  ? Fiber.await(streamFiber).pipe(Effect.as(false))
                  : Effect.raceFirst(
                      Fiber.await(streamFiber).pipe(Effect.as(false)),
                      Effect.sleep(
                        Duration.millis(Math.max(0, deadlineMs - (performance.now() - requestStarted))),
                      ).pipe(Effect.as(true)),
                    ),
              ),
            )
          let waited: number | false = firstTokenTimeout
          let timedOut = yield* silentUntil(firstTokenTimeout)
          // The first-output wait only moves the request to another target. With none left to take it,
          // ending this attempt would only turn a slow answer into an error, so the target keeps going
          // until the route's last-target limit instead.
          const lastTarget = ModelRoute.lastTargetTimeout(input.model.routing!.policy)
          if (timedOut && (lastTarget === false || lastTarget > firstTokenTimeout)) {
            const check = canMoveOn(input)
            const moveOn = yield* restore(
              input.routeBudget?.within(check).pipe(Effect.orElseSucceed(() => false)) ?? check,
            )
            // Output, or the end of the stream, may have arrived while that was decided: the attempt stands.
            if ((yield* Deferred.isDone(firstOutput)) || streamFiber.pollUnsafe() !== undefined) timedOut = false
            else if (!moveOn) {
              yield* Effect.logInfo("last target kept past the first-output wait", {
                routeID: input.model.routing?.routeID,
                target: `${input.model.ref.providerID}/${input.model.ref.id}`,
                firstTokenTimeoutMs: firstTokenTimeout,
                lastTargetTimeoutMs: lastTarget,
              })
              waited = lastTarget
              timedOut = yield* silentUntil(lastTarget)
            }
          }
          stream = timedOut
            ? yield* Fiber.interrupt(streamFiber).pipe(
                Effect.as(
                  Exit.fail(
                    new AIError({
                      reason: new TransportError({
                        message: `No response output within ${waited}ms`,
                        transport: "http",
                        operation: "request",
                        code: "Timeout",
                      }),
                    }),
                  ),
                ),
              )
            : yield* Fiber.join(streamFiber)
        }
        // The provider's response ends here. Tools or an overflow compaction can keep the step running for
        // minutes after it. That time counts in the step's end (`time_ended`, `time.completed`), while the
        // response time and speed that the route log and pool health judge the model by stop here.
        const streamedAt = performance.now()
        const streamFailure = Option.getOrUndefined(Exit.findErrorOption(stream))
        const streamDefect =
          Exit.isFailure(stream) && Cause.hasDies(stream.cause) ? Cause.squash(stream.cause) : undefined
        const streamInterrupted = Exit.hasInterrupts(stream)
        // Cancelled before the start snapshot existed: record nothing, as when the capture preceded the request.
        if (
          Exit.isFailure(stream) &&
          streamInterrupted &&
          !publisher.hasStarted() &&
          !pendingStartSnapshot.pollUnsafe()
        )
          return yield* Effect.failCause(stream.cause)
        if (publisher.hasStarted()) yield* publisher.streamed()
        if (streamInterrupted) yield* stopTools
        const fibers = toolRuns.map((run) => run.fiber)
        // Waiting for every tool hides a failure behind a sibling that keeps running, so a decline would leave the
        // step waiting for that sibling instead of stopping it. Watch for the first failure and stop the rest.
        const firstFailure =
          fibers.length === 0
            ? Effect.never
            : Effect.raceAll(
                fibers.map((fiber) =>
                  Fiber.await(fiber).pipe(
                    Effect.flatMap((exit) => (Exit.isFailure(exit) ? Effect.void : Effect.never)),
                  ),
                ),
              )
        const joined = yield* restore(
          Effect.raceAll([
            Fiber.awaitAll(fibers),
            firstFailure.pipe(Effect.andThen(stopTools), Effect.andThen(Fiber.awaitAll(fibers))),
          ]),
        ).pipe(Effect.exit)
        if (!streamInterrupted && Exit.isFailure(joined)) yield* stopTools
        // Read each tool's exit once all have ended, so what they raised while stopping (a decline, a defect) counts.
        const exits = Exit.isSuccess(joined) ? joined.value : yield* Fiber.awaitAll(fibers)
        const tools = classifyToolExits(exits, toolRuns, Exit.hasInterrupts(joined))
        // A server handing its process daemon over leaves the step as a crash would: unsettled calls and no step end.
        // The next server settles them when the Session resumes, and takes over the shell commands still running for
        // them. Any other interrupt settles the calls here.
        if (
          (streamInterrupted || tools.interrupted) &&
          tools.declines.length === 0 &&
          input.interruption?.() !== "user" &&
          input.handoffPrepared?.() === true
        )
          return yield* Effect.interrupt

        let retryBudgetError: SessionError.Error | undefined
        // Retry work may wait on resolution, plugins, or summary streams. Tools and durable
        // step settlement stay outside the deadline so they can finish recording the outcome.
        const withinBudget = <T>(effect: Effect.Effect<T>) => {
          if (!input.routeBudget) return restore(effect)
          return restore(input.routeBudget.within(effect)).pipe(
            Effect.catchTag("Session.StepFailedError", (failure) =>
              Effect.sync(() => {
                retryBudgetError = failure.error
                return undefined
              }),
            ),
          )
        }
        const finish = provider.state.finish
        const accounting = ModelRouteLog.accounting(finish ? [finish.usage] : [], input.model.cost)
        if (
          !publisher.record().outputStarted &&
          streamFailure instanceof AIError &&
          streamFailure.details.kind === "context-overflow" &&
          (yield* withinBudget(input.recoverOverflow))
        ) {
          yield* Effect.logWarning("provider rejected the request as too long; compacting", {
            sessionID: input.sessionID,
            model: input.model.ref,
            message: streamFailure?.message,
          })
          ModelRouteLog.record({
            kind: "attempt",
            row: {
              time_started: wallStarted,
              time_ended: Date.now(),
              session_id: input.sessionID,
              assistant_message_id: input.assistantMessageID,
              route_id: input.model.routing?.routeID ?? "",
              provider_id: input.model.ref.providerID,
              model_id: input.model.ref.id,
              variant: input.model.ref.variant,
              credential_id: input.model.servingCredentialID ?? input.model.routing?.credentialID,
              outcome: "failure",
              error_tag: "ContextOverflow",
              error_message: streamFailure?.message,
              retryable: false,
              output_started: false,
              response_ms: streamedAt - requestStarted,
              ...accounting,
              continuation_index: input.continuation?.index,
            },
            continuationOfMessageID: input.continuation?.of,
          })
          return Outcome.Compacted()
        }

        if (
          !publisher.record().outputStarted &&
          streamFailure instanceof AIError &&
          streamFailure.details.kind === "invalid-reasoning" &&
          sendsEmptySignature(input.prepared.request, providerMetadataKey) &&
          (yield* restore(input.recoverSignature))
        ) {
          yield* Effect.logWarning("provider rejected thinking with an empty signature; requiring signatures", {
            sessionID: input.sessionID,
            provider: input.model.ref.providerID,
            model: input.model.ref.id,
          })
          // Every attempt lands in the route ledger, as the compaction recovery above does.
          ModelRouteLog.record({
            kind: "attempt",
            row: {
              time_started: wallStarted,
              time_ended: Date.now(),
              session_id: input.sessionID,
              assistant_message_id: input.assistantMessageID,
              route_id: input.model.routing?.routeID ?? "",
              provider_id: input.model.ref.providerID,
              model_id: input.model.ref.id,
              variant: input.model.ref.variant,
              credential_id: input.model.servingCredentialID ?? input.model.routing?.credentialID,
              outcome: "failure",
              error_tag: "InvalidReasoning",
              error_message: streamFailure.message,
              retryable: true,
              output_started: false,
              response_ms: streamedAt - requestStarted,
              ...accounting,
              continuation_index: input.continuation?.index,
            },
            continuationOfMessageID: input.continuation?.of,
          })
          return Outcome.RequireSignature()
        }

        const recorded = publisher.record()
        const contentFiltered =
          Exit.isSuccess(stream) && recorded.finish?.finish === "content-filter" ? recorded.failure : undefined
        const unknownFinish =
          Exit.isSuccess(stream) && recorded.finish?.finish === "unknown"
            ? new AIError({
                reason: new InvalidProviderOutputError({
                  message: "The provider response ended with an unknown finish reason.",
                  classification: "incomplete-stream",
                }),
              })
            : undefined
        const contentFilterFailure = contentFiltered
          ? new AIError({ reason: new ContentPolicyError({ message: contentFiltered.message }) })
          : undefined
        const llmFailure =
          (streamFailure instanceof AIError ? streamFailure : undefined) ?? unknownFinish ?? contentFilterFailure
        const failureError =
          contentFiltered ??
          (llmFailure
            ? toSessionError(llmFailure, { credentialMethodID: input.model.servingMethodID, model: input.model.ref })
            : undefined)
        const providerError =
          contentFiltered ??
          (failureError && !recorded.providerFailed ? failureError : undefined) ??
          // The publisher dies on an invariant violation in provider data, such as a repeated tool call id.
          // Settle the assistant and its tools with that defect before the cause leaves the step.
          (streamDefect !== undefined && recorded.outputStarted ? toSessionError(streamDefect) : undefined)
        // Usage and rate-limit state are recorded where the outcome is first known. The attempt
        // row itself is written via recordAttempt below, after the failover decision, so it
        // can name where the attempt failed over to; it still precedes every return past that
        // point, so a failure that fails over, retries or recovers is recorded like any
        // other — and an interruption during the retry hook records it too (see recordAttempt).
        const failed = llmFailure !== undefined
        const timedOut = failed && llmFailure.reason._tag === "Transport" && llmFailure.reason.code === "Timeout"
        const tokens = recorded.finish ? SessionUsage.tokens(recorded.finish.usage) : undefined
        if (provider.state.admitted) ModelRoute.recordUsage(input.model.ref, ModelRouteLog.attemptTokens(accounting))
        const failureLog = failed ? ModelRouteLog.failureFields(llmFailure.reason) : undefined
        if (failed)
          ModelRoute.observeRateLimit(
            input.model.ref,
            ModelRouteLimits.snapshot(
              (llmFailure.reason as { rateLimit?: ModelRouteLimits.Details }).rateLimit,
              Date.now(),
            ),
            Date.now(),
            input.model.routing?.credentialID,
          )
        // Backstop (#2253): a tier-limit answer that still slips through — a race,
        // or traffic from another client the local limiter never metered — holds
        // the provider's whole membership account out of rotation until the reset
        // the error states, so no further attempt is spent against the cap.
        if (failed && llmFailure && isTierLimitFailure(llmFailure)) {
          const reason = llmFailure.reason as { message?: string; body?: string }
          ModelRoute.recordTierLimit(
            input.model.ref,
            `${reason.message ?? ""} ${reason.body ?? ""}`,
            Date.now(),
            input.model.membership?.canonical,
          )
        }
        // A quota-exhaustion answer gates its pool until the reset it stated (#984): the
        // credential when the attempt carried one, the provider itself otherwise. Selection
        // then stops spending attempts — and collecting 429s — on an exhausted pool. The
        // text check catches providers that report exhaustion without a quota tag
        // (commandcode's "insufficient credits" arrives as an unknown-provider error).
        const quotaClassification = failed && llmFailure ? quotaFailureClassification(llmFailure) : undefined
        if (llmFailure && quotaClassification) {
          const hint = failureHint(llmFailure)
          ModelRoute.observeQuotaFailure(
            input.model.ref,
            input.model.routing?.credentialID,
            hint.retryAfterMs === undefined ? undefined : Date.now() + hint.retryAfterMs,
            Date.now(),
            // Only a real exhaustion answer may install an increase-only balance hold; a
            // plain HTTP 429 rate limit keeps its stated timed recovery (#1014, #1380).
            quotaClassification,
            locationDirectory,
          )
        }
        // A success that advertised no limit headers replaces the serving credential's hold:
        // the provider's last word for that credential is now a healthy response (#870). Only
        // a successful stream counts: an interrupted one never got the provider's answer, so
        // it must not release a hold the provider may still be enforcing.
        if (!failed && Exit.isSuccess(stream) && rateLimit.capture.snapshot === undefined)
          ModelRoute.clearRateLimit(input.model.ref, input.model.routing?.credentialID)
        const routeFailure =
          llmFailure !== undefined &&
          (llmFailure.isRetryable ||
            llmFailure.reason._tag === "Authentication" ||
            llmFailure.reason._tag === "QuotaExceeded")
        // A content-policy rejection is the provider refusing this request, not the target
        // failing: it never counts against route health, quota or cooldown state, it is
        // never retried on the same target, but the request does fail over (#1084).
        const policyFailure = llmFailure !== undefined && llmFailure.reason._tag === "ContentPolicy"
        // #1806: a failure can indict the target without being retryable, an auth refusal,
        // or a quota tag — a deterministic rejection naming the target's own configuration
        // (a model the provider no longer serves arrives as an unclassified InvalidRequest),
        // a target-side timeout, an operation this target does not support, a route that
        // does not resolve. Those are availability classes the routeFailure test above does
        // not admit, and they cascade like any other target failure: a session moves to the
        // next candidate on ANY candidate error and errors only when every candidate is
        // exhausted (Drew, 2026-11-06). Classified InvalidRequest failures (context
        // overflow, payload too large) indict the request, not the target — size recovery
        // owns them, and every candidate would reject the same request identically — so
        // they stay out.
        const cascadeFailure =
          llmFailure !== undefined &&
          (llmFailure.reason._tag === "Timeout" ||
            llmFailure.reason._tag === "UnsupportedOperation" ||
            (llmFailure.reason._tag === "InvalidRequest" &&
              (llmFailure.reason.classification === undefined ||
                // An InvalidRequest whose text carries the provider's own
                // exhaustion wording (code#8086): the failureHint quota
                // evidence indicts the TARGET, not this request, so the
                // session walks to the next candidate instead of dying on a
                // leg that has already answered 100%. The classified
                // shapes (context overflow, payload too large) state no
                // quota in their text and stay out, as before: they indict
                // the request, and size recovery owns them.
                failureHint(llmFailure).quota)))
        // A content-filter finish is the same refusal delivered as a finish reason rather
        // than an error: the attempt is recorded as a policy rejection (below), never as a
        // success or a general failure (#1084).
        const policyFinish = !failed && recorded.finish?.finish === "content-filter"
        // #1903: a completion that finished having produced nothing — no text, no reasoning,
        // no tool call — counts toward the session's empty-completion streak for this target.
        // At the limit the attempt is treated as a failure below: its row is recorded as one,
        // the target is benched, and the turn fails over or ends with a visible error instead
        // of another silent "success".
        const emptyKey = `${input.sessionID ?? input.assistantMessageID}|${input.model.ref.providerID}/${input.model.ref.id}`
        const emptyOutput = tokens ? tokens.output + tokens.reasoning : 0
        const emptyCompletion =
          !failed &&
          !policyFinish &&
          recorded.finish !== undefined &&
          !recorded.outputStarted &&
          !recorded.needsContinuation &&
          emptyOutput > 0 &&
          emptyOutput <= EMPTY_COMPLETION_MAX_OUTPUT_TOKENS
        const emptyStreak = emptyCompletion ? countEmptyCompletion(emptyKey) : 0
        if (!emptyCompletion && !failed && recorded.finish !== undefined) clearEmptyCompletions(emptyKey)
        const emptyTripped = emptyStreak >= EMPTY_COMPLETION_LIMIT
        const emptyError: SessionError.Error | undefined = emptyTripped
          ? {
              type: "provider.empty-completion",
              message: `The provider completed ${emptyStreak} consecutive requests with no message (no text, reasoning, or tool call), so the streak is treated as a failed attempt.`,
              provider: String(input.model.ref.providerID),
              model: String(input.model.ref.id),
            }
          : undefined
        const stoppedByBudget =
          llmFailure?.reason._tag === "Transport" && llmFailure.reason.code === "RetryBudgetExceeded"
        retryBudgetError ??=
          input.routeBudget &&
          !streamInterrupted &&
          !tools.interrupted &&
          tools.declines.length === 0 &&
          (routeFailure ||
            cascadeFailure ||
            policyFailure ||
            policyFinish ||
            emptyTripped ||
            stoppedByBudget)
            ? yield* input.routeBudget.exhausted()
            : undefined
        const resolveNext = (effect: ReturnType<NonNullable<SessionRunnerModel.Resolved["routing"]>["fallback"]>) =>
          withinBudget(effect.pipe(Effect.orElseSucceed(() => undefined)))
        // The failover decision: where this attempt moves to, if anywhere. It is computed
        // after the retry hook below, and the attempt row names its destination.
        let failover: { readonly model: SessionRunnerModel.Resolved; readonly overTo: string } | undefined
        // Where the turn continues, in a new reply, when the attempt failed after its output started.
        let continueOn: { readonly model: SessionRunnerModel.Resolved; readonly overTo: string } | undefined
        // The attempt row is written exactly once, normally after the failover decision so
        // it can name the destination. The retry hook runs behind restore(), so a session
        // interrupted while the hook runs would otherwise exit before that write and the
        // completed attempt would vanish from route history: the hook's interruption path
        // writes the row instead, with no destination known yet.
        let attemptRecorded = false
        const recordAttempt = () => {
          if (attemptRecorded || !provider.state.admitted) return
          attemptRecorded = true
          ModelRouteLog.record({
            kind: "attempt",
            row: {
              time_started: wallStarted,
              time_ended: Date.now(),
              session_id: input.sessionID,
              assistant_message_id: input.assistantMessageID,
              route_id: input.model.routing?.routeID ?? "",
              provider_id: input.model.ref.providerID,
              model_id: input.model.ref.id,
              variant: input.model.ref.variant,
              credential_id: input.model.servingCredentialID ?? input.model.routing?.credentialID,
              outcome: streamInterrupted || stoppedByBudget
                ? "interrupted"
                : timedOut
                  ? "timeout"
                  : failed || policyFinish || emptyTripped
                    ? "failure"
                    : "success",
              ...failureLog,
              error_tag:
                failureLog?.error_tag ??
                (policyFinish ? "ContentPolicy" : emptyTripped ? "EmptyCompletion" : undefined),
              // A failed request's own details win; a successful one keeps what its response said.
              quota: failureLog?.quota ?? (rateLimit.capture.snapshot && { ...rateLimit.capture.snapshot }),
              retryable: failed ? !stoppedByBudget && llmFailure.isRetryable : undefined,
              output_started: recorded.outputStarted,
              failed_over_to: failover?.overTo ?? continueOn?.overTo,
              first_token_ms: firstOutputAt === undefined ? undefined : firstOutputAt - requestStarted,
              response_ms: streamedAt - requestStarted,
              tokens_per_second:
                tokens && firstOutputAt !== undefined
                  ? ((tokens.output + tokens.reasoning) * 1_000) / Math.max(1, streamedAt - firstOutputAt)
                  : undefined,
              hedged: raced !== undefined,
              ...accounting,
              cache_savings_usd: tokens ? SessionUsage.calculateCacheSavings(input.model.cost, tokens) : undefined,
              continuation_index: input.continuation?.index,
            },
            continuationOfMessageID: input.continuation?.of,
          })
        }
        const retry =
          !retryBudgetError && llmFailure && failureError && llmFailure.details.kind !== "context-overflow"
            ? yield* withinBudget(
                input.retry(
                  llmFailure,
                  failureError,
                  llmFailure.isRetryable ||
                    (input.model.routing !== undefined && !recorded.outputStarted && routeFailure) ||
                    (recorded.outputStarted && isInterruptedStream(llmFailure)),
                ),
              ).pipe(Effect.onInterrupt(() => Effect.sync(recordAttempt)))
            : undefined

        // A target gets `attempts` requests before the route moves on. The failure only counts against
        // the target's health once it is given up on.
        const retryKey = `${input.assistantMessageID}|${input.model.ref.providerID}/${input.model.ref.id}`
        // A dead or walled leg (code#9549: an auth refusal, an exhausted quota, an
        // account-disabled refusal) is never re-issued on the same target, whatever
        // the retry hook decided: the failure falls through to the health accounting
        // below, which benches the target through ModelRoute.failed, and to the
        // failover walk, which moves this turn to the next candidate.
        const deadLeg = llmFailure !== undefined && SessionRunnerRetry.neverRetry(llmFailure)
        const sameTargetRetry =
          input.model.routing !== undefined &&
          llmFailure !== undefined &&
          routeFailure &&
          !deadLeg &&
          !recorded.outputStarted &&
          retry?.retry === true &&
          // A transient failure on a target with a good record gets another try; a rate limit or a
          // target that keeps failing moves the turn on immediately.
          !isRateLimited(llmFailure) &&
          ModelRoute.steady(input.model.routing.target, input.model.routing.credentialID, locationDirectory) &&
          (failedAttempts.get(retryKey) ?? 0) + 1 < input.model.routing.attempts
        if (sameTargetRetry) {
          countFailedAttempt(retryKey)
        } else clearFailedAttempt(retryKey)
        // A policy rejection bypasses the health accounting below, so it must also settle
        // any half-open probe claim this attempt carried: failed()/completed() normally
        // settle it, and an outstanding claim would strand the target's route recovery
        // (probeDue stays false) until the bench expires (#1084). The same holds for the
        // refusal delivered as a content-filter finish, which settles nothing either:
        // completed() is gated on !providerFailed and failed() needs an llmFailure (#1620).
        // A local retry deadline also says nothing about the health of this particular target.
        if (policyFailure || policyFinish || stoppedByBudget) SessionRunnerModel.releaseProbe(input.model)
        // Health accounting is broader than current-request failover: a terminal non-retryable
        // error still makes the target unhealthy for later selections. Keep the routeFailure gate
        // below so this does not broaden which failures may move the current request elsewhere.
        if (
          input.model.routing &&
          llmFailure &&
          failureError &&
          !policyFailure &&
          !stoppedByBudget &&
          llmFailure.details.kind !== "context-overflow" &&
          !sameTargetRetry &&
          (routeFailure || !retry?.retry || recorded.outputStarted)
        )
          ModelRoute.failed(
            input.model.routing.target,
            input.model.routing.policy,
            Date.now(),
            failureHint(llmFailure),
            input.model.routing.credentialID,
            locationDirectory,
            input.model.routing.probeClaim,
            input.model.ref.variant,
          )
        // The failover return itself is deferred until after the attempt row is written,
        // so the row can name the destination.
        // Failover is not gated on the retry hook: the hook decides whether the SAME target
        // gets another request (sameTargetRetry / the Retry outcome below), not whether the
        // route may move on. A declined retry therefore cascades instead of killing the turn
        // while eligible candidates remain (#1014).
        // Output already started keeps this gate closed on purpose: partial output is already
        // published on this assistant message, so another model's output must not be appended
        // to it. That case continues in a new assistant message instead, on the next member of
        // this attempt's own fallback chain (the ContinueOn outcome below) — whether or not a
        // retry was granted. A granted retry is spent on that continuation, never on blind
        // re-selection: re-selection dealt the just-failed member again in the recovery-three
        // run (#2681). Only when the chain serves no member does a granted retry fall back to
        // the Retry outcome's re-selection.
        if (
          !retryBudgetError &&
          input.model.routing &&
          llmFailure &&
          failureError &&
          (routeFailure || policyFailure || cascadeFailure) &&
          !sameTargetRetry
        ) {
          if (!recorded.outputStarted) {
            // #6: before moving to a different target, a quota-class failure with no output yet
            // may switch to the next eligible credential on the same provider and re-issue the
            // same target (proximity: credential -> leaf -> sibling plan -> next route). There
            // is no per-message switch cap: each switched resolution carries its own
            // credentialFallback excluding every credential this chain has already served,
            // so repeated switches walk the provider's eligible credentials in order, try
            // each at most once, and stop when none remain --
            // only then does the route fallback below run.
            if (isQuotaFailure(llmFailure) && input.model.routing.credentialFallback) {
              const switched = yield* resolveNext(input.model.routing.credentialFallback())
              if (switched) {
                const credentialID = switched.routing?.credentialID
                failover = { model: switched, overTo: `credential:${credentialID ?? "unknown"}` }
                yield* Effect.logInfo("credential failover", {
                  routeID: input.model.routing.routeID,
                  target: `${input.model.routing.target.providerID}/${input.model.routing.target.id}`,
                  credentialID,
                  reason: failureError?.message,
                })
              }
            }
            if (!failover && !retryBudgetError) {
              const fallback = yield* resolveNext(input.model.routing.fallback())
              if (fallback) {
                failover = {
                  model: fallback,
                  overTo: `${fallback.ref.providerID}/${fallback.ref.id}`,
                }
                yield* Effect.logInfo("model route failover", {
                  routeID: input.model.routing.routeID,
                  from: `${input.model.routing.target.providerID}/${input.model.routing.target.id}`,
                  to: `${fallback.ref.providerID}/${fallback.ref.id}`,
                  reason: failureError?.message,
                })
              }
            }
            if (failover && input.sessionID)
              ModelRoute.moved(input.model.routing.routeID, input.sessionID, input.model.routing.target)
          } else if (!policyFailure && tools.declines.length === 0 && !tools.interrupted) {
            // The turn moves on to the next member: either no further request was granted —
            // the failure cannot be retried, or the step's retry budget (the route's
            // `attempts`, two by default) is spent — or a retry WAS granted and is spent
            // here, on the continuation this branch deals. That budget is for asking again,
            // and must not end a pool's turn while another member could answer (#1806: a
            // session errors only when every candidate is exhausted); nor may a granted
            // retry re-ask the member that just failed, which blind re-selection did
            // (#2681). The next member comes from this attempt's own fallback chain, which
            // skips every member already tried, so no member is asked twice and the walk
            // ends after the last one.
            const fallback = yield* resolveNext(input.model.routing.fallback())
            if (fallback) {
              continueOn = {
                model: fallback,
                overTo: `${fallback.ref.providerID}/${fallback.ref.id}`,
              }
              yield* Effect.logInfo("model route continues on the next member after output", {
                routeID: input.model.routing.routeID,
                from: `${input.model.routing.target.providerID}/${input.model.routing.target.id}`,
                to: continueOn.overTo,
                reason: failureError?.message,
              })
              if (input.sessionID)
                ModelRoute.moved(input.model.routing.routeID, input.sessionID, input.model.routing.target)
            }
          }
        }

        // #1903: an empty-completion streak at the limit benches the target like any other
        // given-up attempt and fails over when the route has a next candidate. (No routing, or
        // no candidate left, falls through to the visible-error return at the end of the step.)
        if (emptyTripped && input.model.routing && !failover) {
          ModelRoute.failed(
            input.model.routing.target,
            input.model.routing.policy,
            Date.now(),
            undefined,
            input.model.routing.credentialID,
            locationDirectory,
            input.model.routing.probeClaim,
            input.model.ref.variant,
          )
          const fallback = retryBudgetError ? undefined : yield* resolveNext(input.model.routing.fallback())
          if (fallback) {
            failover = {
              model: fallback,
              overTo: `${fallback.ref.providerID}/${fallback.ref.id}`,
            }
            if (input.sessionID)
              ModelRoute.moved(input.model.routing.routeID, input.sessionID, input.model.routing.target)
          }
        }
        // A refusal delivered as a content-filter finish before any output fails over like
        // the same refusal delivered as an error (policyFailure above): this target declined
        // the request, another member of the pool may not. Health and quota stay untouched,
        // as for every policy rejection (#1084). Once output started the gate stays closed:
        // another model's output must not be appended to the published partial reply.
        const policyFinishError = policyFinish ? recorded.failure : undefined
        if (!retryBudgetError && policyFinishError && input.model.routing && !failover && !recorded.outputStarted) {
          const fallback = yield* resolveNext(input.model.routing.fallback())
          if (fallback) {
            failover = {
              model: fallback,
              overTo: `${fallback.ref.providerID}/${fallback.ref.id}`,
            }
            yield* Effect.logInfo("model route failover after a content-filter finish", {
              routeID: input.model.routing.routeID,
              from: `${input.model.routing.target.providerID}/${input.model.routing.target.id}`,
              to: failover.overTo,
            })
            if (input.sessionID)
              ModelRoute.moved(input.model.routing.routeID, input.sessionID, input.model.routing.target)
          }
        }
        recordAttempt()
        const usage = recorded.finish?.usage
        yield* Effect.annotateCurrentSpan({
          ...(firstOutputAt === undefined ? {} : { "opencode.llm.first_output_ms": firstOutputAt - requestStarted }),
          ...(recorded.finish === undefined ? {} : { "gen_ai.response.finish_reasons": [recorded.finish.finish] }),
          ...(usage?.inputTokens === undefined ? {} : { "gen_ai.usage.input_tokens": usage.inputTokens }),
          ...(usage?.outputTokens === undefined ? {} : { "gen_ai.usage.output_tokens": usage.outputTokens }),
          ...(usage?.cacheReadInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_read.input_tokens": usage.cacheReadInputTokens }),
          ...(usage?.cacheWriteInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_creation.input_tokens": usage.cacheWriteInputTokens }),
          ...(llmFailure === undefined ? {} : { "error.type": llmFailure.reason._tag }),
        })
        if (
          !retryBudgetError &&
          input.recoverContinuation &&
          llmFailure?.reason._tag === "Transport" &&
          (llmFailure.reason.recovery === "retry-full" || llmFailure.reason.recovery === "rotate-and-retry-full") &&
          !recorded.outputStarted
        )
          return Outcome.RecoverFull()
        if (failover && failureError) return Outcome.Failover({ model: failover.model, error: failureError })
        if (failover && emptyError) return Outcome.Failover({ model: failover.model, error: emptyError })
        if (failover && policyFinishError) return Outcome.Failover({ model: failover.model, error: policyFinishError })
        // The stream publisher already recorded an explicit content-filter finish.
        const terminalBudgetError = contentFiltered || policyFinish ? undefined : retryBudgetError
        const llmError = terminalBudgetError ?? providerError
        if (!retryBudgetError && llmFailure && llmError && retry?.retry && !recorded.outputStarted) {
          const decision = SessionRunnerRetry.withRecheckFloor(retry, input.model.routing?.recheckAt)
          // Wall ending (#12228): a wall-class failure (RateLimit /
          // QuotaExceeded) on a routed step whose granted wait is the wall's
          // own — past WALL_ENDING_MIN_DELAY_MS — does not sleep in-lane.
          // Reaching this branch means the failover walk above served no
          // candidate (the Failover outcome did not fire), so the sleep would
          // hold the session's lane against a walled door until its reset —
          // the #10085 freeze at "retry attempt 2". The step falls through
          // instead: the quota-wall gate below ends it in the structured
          // wall state when the host render tool is present, and the
          // ordinary failure ending below applies when it is not — prompt
          // either way, and re-launchable once the bench's reset passes.
          // Unrouted steps (compaction, a bare model) and short stated waits
          // keep the in-lane retry exactly as before.
          const wallEnding =
            input.model.routing !== undefined &&
            (llmFailure.reason._tag === "RateLimit" || llmFailure.reason._tag === "QuotaExceeded") &&
            decision.delay > WALL_ENDING_MIN_DELAY_MS
          if (!wallEnding) {
            // Retry state projects onto the existing assistant, even before it has produced output.
            yield* publisher.startAssistant()
            // No failover candidate served (the Failover outcome above did not
            // fire): a last-resort seat's retry waits for its recheck instant —
            // the earliest excluded candidate's re-admission — rather than
            // re-resolving into the same wall on the short schedule (#1806).
            return Outcome.Retry({ error: llmError, decision })
          }
        }
        if (llmError && !recorded.providerFailed) yield* publisher.failAssistant(llmError)

        for (const decline of tools.declines)
          yield* publisher.failTool(decline.call.id, {
            type: "aborted",
            message: input.isLocationClosed()
              ? "Interaction cancelled because the location shut down"
              : decline.reason._tag === "QuestionTool.CancelledError"
                ? decline.reason.message
                : "The user declined this tool call",
          })
        const interrupted = tools.declines.length > 0 || streamInterrupted || tools.interrupted
        const toolFailure = interrupted
          ? TOOLS_INTERRUPTED
          : tools.failure !== undefined
            ? toSessionError(Cause.squash(tools.failure))
            : recorded.providerFailed
              ? TOOLS_INTERRUPTED
              : undefined
        if (toolFailure) yield* publisher.failUnsettledTools(toolFailure)
        if (interrupted) yield* publisher.failAssistant(STEP_INTERRUPTED)

        // Parsers may leave unfinished calls without an execution event. Skip when the provider already
        // failed the step (e.g. content-filter, which also sets llmError), since tools were settled above.
        if (!recorded.providerFailed && (llmError || Exit.isSuccess(stream))) {
          const missing = yield* publisher.failUnsettledTools(RESULT_MISSING, "hosted")
          if (missing && !llmError && !recorded.finish) yield* publisher.failAssistant(RESULT_MISSING)
          yield* publisher.failIncompleteTools()
        }

        const record = publisher.record()
        if (
          input.model.routing &&
          Exit.isSuccess(stream) &&
          record.finish &&
          !record.failure &&
          !record.providerFailed &&
          firstOutputAt !== undefined
        ) {
          const outputDuration = Math.max(1, streamedAt - firstOutputAt)
          ModelRoute.completed(
            input.model.routing.target,
            input.model.routing.policy,
            {
              firstTokenMs: firstOutputAt - requestStarted,
              responseMs: streamedAt - requestStarted,
              tokensPerSecond:
                (tokens ? (tokens.output + tokens.reasoning) * 1_000 : 0) / outputDuration,
            },
            Date.now(),
            input.model.routing.credentialID,
            locationDirectory,
            input.model.routing.probeClaim,
            input.model.ref.variant,
          )
          if (input.sessionID)
            ModelRoute.served(
              input.model.routing.routeID,
              input.sessionID,
              input.model.routing.target,
              locationDirectory,
            )
        }
        if (record.finish || record.failure) {
          const startSnapshot = yield* Fiber.join(pendingStartSnapshot)
          const snapshot = yield* snapshots.capture()
          const files =
            startSnapshot && snapshot
              ? startSnapshot === snapshot
                ? []
                : yield* snapshots
                    .files({ from: startSnapshot, to: snapshot })
                    .pipe(Effect.orElseSucceed(() => undefined))
              : undefined
          const usage = record.finish ? SessionUsage.record(record.finish.usage, input.model.cost) : undefined
          if (usage) yield* Effect.annotateCurrentSpan("opencode.usage.cost_usd", usage.cost)
          const notices =
            record.finish && usage && !record.failure && files?.length
              ? yield* planNotices({ from: startSnapshot, to: snapshot }).pipe(Effect.orElseSucceed(() => undefined))
              : undefined
          if (record.failure) yield* publisher.publishStepFailure({ ...usage, snapshot, files })
          if (record.finish && usage && !record.failure)
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID: input.sessionID,
              assistantMessageID: yield* publisher.startAssistant(),
              finish: record.finish.finish,
              rawFinish: record.finish.rawFinish,
              native: record.finish.native,
              ...usage,
              snapshot,
              files,
              ...(notices ? { planNotices: notices } : {}),
            })
        }
        if (terminalBudgetError) return yield* new StepFailedError({ error: terminalBudgetError })

        // Output already started: a continuation the fallback chain dealt above wins over
        // the retry outcome — the granted retry was spent dealing it. Only a granted retry
        // the chain could not serve continues by re-selection, on a fresh assistant message.
        if (continueOn && llmError && record.outputStarted && tools.declines.length === 0 && !tools.interrupted)
          return Outcome.ContinueOn({ model: continueOn.model, error: llmError })
        if (
          !retryBudgetError &&
          llmError &&
          retry?.retry &&
          record.outputStarted &&
          tools.declines.length === 0 &&
          !tools.interrupted
        )
          return Outcome.Retry({ error: llmError, decision: retry, freshAssistant: true })

        // Quota wall (#2384 slice 3): every serving path above — same-target
        // retry, credential switch, route failover, continuation — has had
        // its chance and none served, so this quota-class failure is the
        // step's fall-through. With the host render tool present, end the
        // step in the structured quota-wall state instead of the bare
        // error: the runner directs the next step to render the quota
        // fallback card and apply the submitted fallback in the same turn.
        // Offered at most once per session until a render answer settles
        // it, so a turn that ignores the card still ends on the next wall.
        // Without the render tool nothing here changes.
        if (
          renderToolPresent &&
          llmFailure &&
          failureError &&
          (quotaClassification !== undefined || isQuotaFailure(llmFailure)) &&
          !streamInterrupted &&
          tools.declines.length === 0 &&
          !tools.interrupted &&
          SessionRunnerRenderWiring.offeredWall(input.sessionID) === undefined
        ) {
          const hint = failureHint(llmFailure)
          const wall: SessionRunnerRenderCard.QuotaWall = {
            providerID: String(input.model.ref.providerID),
            modelID: String(input.model.ref.id),
            ...(hint.quotaResetAtMs !== undefined
              ? { resetAt: hint.quotaResetAtMs }
              : hint.retryAfterMs !== undefined
                ? { resetAt: Date.now() + hint.retryAfterMs }
                : {}),
            ...(failureError.message ? { message: failureError.message } : {}),
          }
          SessionRunnerRenderWiring.offerWall(input.sessionID, wall)
          return Outcome.QuotaWall({ wall, error: failureError })
        }

        if (Exit.isFailure(stream)) return yield* Effect.failCause(stream.cause)
        if (tools.declines.length > 0) {
          if (input.isLocationClosed()) return Outcome.Completed({ needsContinuation: true })
          // A decline is the user stopping the turn, not a shutdown: it must release the claim, not resume on restart.
          if (input.stopReason) yield* input.stopReason("user")
          return yield* Effect.interrupt
        }
        if (tools.interrupted && tools.failure) return yield* Effect.failCause(tools.failure)
        if (tools.interrupted && Exit.isFailure(joined)) return yield* Effect.failCause(joined.cause)
        if (emptyTripped && emptyError) {
          yield* publisher.failAssistant(emptyError)
          return yield* new StepFailedError({ error: emptyError })
        }
        if (record.failure) return yield* new StepFailedError({ error: record.failure })
        const needsContinuation =
          !endsTurn && input.prepared.request.toolChoice?.type !== "none" && record.needsContinuation
        if (record.finish?.finish === "length") return Outcome.OutputLimit({ needsContinuation })
        return Outcome.Completed({ needsContinuation })
      }),
    )
  }, Effect.scoped)

  /** The part of an attempt after the membership gate: one request, or two
   * when the route hedges (see SessionHedge.race). Split out of `attempt` so a
   * gate-acquired primary composes with hedging (#2383): `attempt` holds the
   * gate slot across this whole body and releases it only when it settles. */
  const attemptAfterGate: Attempt = Effect.fn("SessionStep.attemptAfterGate")(function* (input: Input) {
    const routing = input.model.routing
    const prepareFor = input.prepareFor
    // A target that keeps giving up is raced at once rather than after the hedge delay, on routes whose
    // autonomy allows it; `fixed` and `rules` routes only fail over.
    const escalate =
      routing !== undefined &&
      ModelRouteAutonomy.races(routing.autonomy) &&
      ModelRoute.escalates(routing.target, routing.credentialID, locationDirectory)
    // Once a turn has been hedged, its retries stay on one request rather than racing again.
    if (!routing || (!routing.hedgeAfterMs && !escalate) || !prepareFor || wasHedged(input.assistantMessageID))
      return yield* run(input)
    const primaryLimit = captureRateLimit(input.model.ref, routing?.credentialID)
    markHedged(input.assistantMessageID)
    // Slot ownership in the composed gate + hedge path (#2253, #2383): the
    // primary's slot, when it carries a membership, is the gate slot `attempt`
    // took before this body and holds until the whole attempt settles — there
    // is no second primary slot to take here. Hedge legs against a capped
    // provider take their own slot against its account here, once, and release
    // when this attempt's outcome settles: a hedge leg on the same account as
    // the primary is a second concurrent request and meters separately.
    const hedgeSlots: Array<{
      membership: SessionMembershipGate.MembershipRef
      result: SessionMembershipGate.GateResult
    }> = []
    const holdHedgeSlot = (model: SessionRunnerModel.Resolved) =>
      Effect.gen(function* () {
        if (!model.membership) return
        const gated = yield* SessionMembershipGate.gate({
          membership: model.membership,
          routeID: routing?.routeID ?? "",
          sessionID: input.sessionID,
          location: locationDirectory,
          lastResort: true,
        })
        if (gated) hedgeSlots.push({ membership: model.membership, result: gated })
      })
    // Releases every hedge slot taken so far, draining the list so a
    // second call releases nothing (membership release is not
    // idempotent). The ensuring below covers the WHOLE composed body —
    // race and run together (#2417): previously the only release lived
    // on run(...), so an interruption or failure inside
    // SessionHedge.race, before run was ever entered, leaked every
    // acquired slot for the process lifetime.
    const releaseHedgeSlots = () => {
      for (const slot of hedgeSlots.splice(0)) SessionMembershipGate.release(slot.membership, slot.result)
    }
    const recordUnselected = (
      model: SessionRunnerModel.Resolved,
      state: ReturnType<typeof request>["state"],
      startedAt: number,
      elapsedMs: number,
      outcome: "interrupted" | "hedged-out",
      estimatedInputTokens?: number,
    ) => {
      const accounting = ModelRouteLog.accounting(state.finish ? [state.finish.usage] : [], model.cost, estimatedInputTokens)
      ModelRoute.recordUsage(model.ref, ModelRouteLog.attemptTokens(accounting))
      ModelRouteLog.record({
        kind: "attempt",
        row: {
          time_started: startedAt,
          time_ended: Date.now(),
          session_id: input.sessionID,
          assistant_message_id: input.assistantMessageID,
          route_id: routing.routeID,
          provider_id: model.ref.providerID,
          model_id: model.ref.id,
          variant: model.ref.variant,
          credential_id: model.servingCredentialID ?? model.routing?.credentialID,
          outcome,
          hedged: true,
          output_started: false,
          response_ms: elapsedMs,
          ...accounting,
          continuation_index: input.continuation?.index,
        },
        continuationOfMessageID: input.continuation?.of,
      })
    }
    return yield* Effect.gen(function* () {
      const primary = request(input, primaryLimit)
      const primaryStartedAt = Date.now()
      let backup: { model: SessionRunnerModel.Resolved; state: typeof primary.state; startedAt: number } | undefined
      const start = Effect.gen(function* () {
        if (input.routeBudget && (yield* input.routeBudget.exhausted())) return Option.none()
        const next = yield* (routing.origin ? routing.origin() : routing.fallback())
        if (!next) return Option.none()
        return yield* prepareFor(next).pipe(
          Effect.tap(() => holdHedgeSlot(next)),
          Effect.map((prepared) => {
            const rateLimit = captureRateLimit(next.ref, next.routing?.credentialID)
            const hedge = request({ ...input, model: next, prepared }, rateLimit, () => {
              ModelRouteLog.record({
                kind: "decision",
                row: {
                  time: Date.now(),
                  session_id: input.sessionID,
                  route_id: routing.routeID,
                  selection: "hedge-race",
                  candidates: [
                    `${input.model.ref.providerID}/${input.model.ref.id}`,
                    `${next.ref.providerID}/${next.ref.id}`,
                  ],
                  reason: "hedge-started",
                },
              })
            })
            backup = { model: next, state: hedge.state, startedAt: Date.now() }
            return Option.some({
              value: { model: next, prepared, rateLimit, state: hedge.state },
              stream: hedge.stream,
            })
          }),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => SessionRunnerModel.releaseProbe(next)),
          ),
        )
      })
      const raced = yield* SessionHedge.race({
        primary: primary.stream,
        afterMs: escalate ? 0 : (routing.hedgeAfterMs ?? 0),
        deadlineMs:
          typeof routing.policy.firstTokenTimeoutMs === "number" ? routing.policy.firstTokenTimeoutMs : 60_000,
        // No next target, or one that cannot be prepared, simply means there is nothing to hedge with.
        // A session that just moved races its origin, where its cache is, rather than the next fallback.
        start: (input.routeBudget?.within(start) ?? start).pipe(Effect.orElseSucceed(() => Option.none())),
      }).pipe(
        // Only the unresolved race owns this cleanup. Once it returns, the normal loser
        // and winner paths own their accounting. Cancellation alone is not usage evidence.
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            for (const leg of [{ model: input.model, state: primary.state, startedAt: primaryStartedAt }, backup]) {
              if (!leg) continue
              SessionRunnerModel.releaseProbe(leg.model)
              if (leg.state.admitted && leg.state.finish?.usage !== undefined)
                recordUnselected(leg.model, leg.state, leg.startedAt, Date.now() - leg.startedAt, "interrupted")
            }
          }),
        ),
      )
      const hedge = raced.hedgeValue
      if (hedge) {
        // The target that lost: the primary when the hedge answered first, otherwise the hedge.
        const loser = raced.winner === "hedge" ? input.model : hedge.model
        const state = raced.winner === "hedge" ? primary.state : hedge.state
        SessionRunnerModel.releaseProbe(loser)
        if (state.admitted) {
          if (!state.expired) ModelRoute.slow(loser.ref, routing.policy, Date.now(), loser.ref.variant)
          recordUnselected(
            loser,
            state,
            Date.now() - raced.loserElapsedMs,
            raced.loserElapsedMs,
            state.expired ? "interrupted" : "hedged-out",
            input.estimatedInputTokens,
          )
        }
      }
      const winner = raced.winner === "hedge" ? raced.value : undefined
      return yield* run(winner ? { ...input, model: winner.model, prepared: winner.prepared } : input, {
        rateLimit: winner ? winner.rateLimit : primaryLimit,
        stream: raced.stream,
        state: winner?.state ?? primary.state,
        startedAt: raced.startedAt,
        ...(raced.outputAt !== undefined ? { outputAt: raced.outputAt } : {}),
      })
    }).pipe(Effect.ensuring(Effect.sync(releaseHedgeSlots)))
  })

  /** One request, or two when the route hedges: see SessionHedge.race. */
  const attempt: Attempt = Effect.fn("SessionStep.attempt")(function* (input: Input) {
    const routing = input.model.routing
    const prepareFor = input.prepareFor
    // Membership gate (#2253): a provider that declares caps meters every start
    // against its one shared account before any request goes out. When the
    // account is full past the bounded wait, the attempt moves to the route's
    // next leg without spending a request — the session never sees the
    // provider's tier-limit refusal. With no next leg the capped target is the
    // last resort and proceeds unmetered rather than failing the session.
    const membership = input.model.membership
    if (membership) {
      const gate = SessionMembershipGate.gate({
        membership,
        routeID: routing?.routeID ?? "",
        sessionID: input.sessionID,
        location: locationDirectory,
        lastResort: routing === undefined,
      })
      const admission = yield* Effect.result(input.routeBudget?.within(gate) ?? gate)
      if (Result.isFailure(admission)) return yield* run(input)
      const gated = admission.success
      if (gated === undefined) {
        const resolve = routing!.fallback()
        const fallback = yield* Effect.result(input.routeBudget?.within(resolve) ?? resolve)
        const next = Result.isSuccess(fallback) ? fallback.success : undefined
        if (next) {
          if (input.sessionID) ModelRoute.moved(routing!.routeID, input.sessionID, routing!.target)
          const prepareNext = prepareFor?.(next)
          if (!prepareNext) return yield* attempt({ ...input, model: next })
          const prepared = yield* Effect.result(input.routeBudget?.within(prepareNext) ?? prepareNext)
          if (Result.isSuccess(prepared)) return yield* attempt({ ...input, model: next, prepared: prepared.success })
          SessionRunnerModel.releaseProbe(next)
          return yield* run(input)
        }
        return yield* run(input)
      }
      // Composition (#2383): holding the gate slot, the attempt continues
      // into the hedge path instead of returning through run() — a capped
      // primary hedges and escalates like any other — and the gate slot is
      // released only when the whole composed attempt settles.
      return yield* attemptAfterGate(input).pipe(
        Effect.ensuring(Effect.sync(() => SessionMembershipGate.release(membership, gated))),
      )
    }
    return yield* attemptAfterGate(input)
  })

  return { attempt }
})

/** Text and codes that name an upstream membership tier-limit answer (#2253): the
 * provider's account cap answered despite the local limiter (a race, or traffic
 * from another client). Detection is deliberately exact — this wording belongs
 * to membership caps alone — so ordinary rate limits never take the
 * account-wide hold. */
const TIER_LIMIT_TEXT = /tier_limit_exceeded|tier[-_\s]?limit|membership (?:concurrency|rpm) limit/i

/** Whether a failure is an upstream membership tier-limit answer (#2253). */
export const isTierLimitFailure = (failure: AIError): boolean => {
  const reason = failure.reason as { code?: string; message?: string; body?: string }
  return reason.code === "tier_limit_exceeded" || TIER_LIMIT_TEXT.test(`${reason.message ?? ""} ${reason.body ?? ""}`)
}

// Thinking the route streamed with an empty signature goes back the same way unless config requires signatures.
const sendsEmptySignature = (request: LLMRequest, key: string) =>
  request.model.compatibility?.requireSignature === undefined &&
  request.messages.some(
    (message) =>
      message.role === "assistant" &&
      message.content.some(
        (part) =>
          part.type === "reasoning" && part.text.trim() !== "" && part.providerMetadata?.[key]?.signature === "",
      ),
  )

const isInterruptedStream = (failure: AIError) => {
  if (failure.reason._tag === "InvalidProviderOutput") return failure.reason.classification === "incomplete-stream"
  if (failure.reason._tag === "Transport") return failure.reason.operation === "read"
  return false
}

/** Tool.Error settles in each fiber; only user declines remain in the typed error channel. */
const classifyToolExits = (
  exits: ReadonlyArray<Exit.Exit<void, Permission.DeclinedError | QuestionTool.CancelledError>>,
  runs: ReadonlyArray<{ readonly call: ToolCall }>,
  // The step was interrupted while it waited for its tools.
  interruptedWhileWaiting: boolean,
) => {
  const declines = exits.flatMap((exit, index) =>
    Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [{ call: runs[index].call, reason: reason.error }] : [],
        )
      : [],
  )
  const causes = exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []))
  const failure = causes
    .flatMap((cause) => {
      if (Cause.hasInterrupts(cause)) return []
      const reasons = cause.reasons.filter(Cause.isDieReason)
      return reasons.length > 0 ? [Cause.fromReasons<never>(reasons)] : []
    })
    .at(0)
  return { interrupted: interruptedWhileWaiting || causes.some(Cause.hasInterrupts), declines, failure }
}

// How long a user's stop waits for the tools it asked to stop before interrupting them.
const COOPERATIVE_STOP = "5 seconds"

type Cancel = ReturnType<typeof makeCancel>

/**
 * A tool call's `cancel`. `trigger` completes it, and reports whether the tool was awaiting it, so would stop on its
 * own; a tool that was not is interrupted instead.
 */
export const makeCancel = () => {
  let listeners = 0
  let cancelled = false
  const gate = Deferred.makeUnsafe<void>()
  return {
    effect: Effect.suspend(() => {
      if (cancelled) return Effect.void
      listeners++
      return Deferred.await(gate).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            listeners--
          }),
        ),
      )
    }),
    trigger: () => {
      cancelled = true
      if (listeners === 0) return false
      Deferred.doneUnsafe(gate, Exit.void)
      return true
    },
  }
}
