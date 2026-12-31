export * as SessionRunnerLLM from "./llm.js"

import { Message } from "@opencode/ai/effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Cause, Duration, Effect, Exit, FiberMap, Layer } from "effect"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { ServerHandoff } from "../../codemode/handoff-signal.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Environments } from "../../environments.js"
import { SessionCwd } from "../cwd.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCompaction } from "../compaction.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { SessionContext } from "../context.js"
import { SessionEvent } from "../event.js"
import { SessionFleetContext } from "../fleet-context.js"
import { SessionInbox } from "../inbox.js"
import { SessionBackground } from "../background.js"
import { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionMessageTable } from "../sql.js"
import { SessionTitle } from "../title.js"
import { MediaLimit } from "../media-limit.js"
import { ThinkingSignature } from "../thinking-signature.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, reach, Service, type Interface, type Position } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { aiClient } from "../../effect/app-node-platform.js"
import { StepFailedError } from "../error.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionRunnerModel } from "./model.js"
import { SessionStep } from "./step.js"
import { SessionRunnerRenderCard } from "./render-card.js"
import { SessionRunnerRenderWiring } from "./render-wiring.js"
import { Model } from "../../model.js"
import { Provider } from "@opencode/schema/provider"
import { ModelPlan } from "../../model-plan.js"
import { PersistentPty } from "../../persistent-pty/index.js"
import { ToolOutput } from "../../tool-output.js"
import { Plugin } from "../../plugin.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { SessionSide } from "../side.js"

const MAX_MEDIA_RECOVERIES = 4

const MAX_STEPS_PROMPT =
  "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."

const CONTINUE_AFTER_INCOMPLETE_STREAM =
  "The previous response was interrupted. Continue from where you left off without repeating completed content."

const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."

const CONTINUE_AFTER_EMPTY_RESPONSE =
  "Your previous response had no visible output. Continue and produce a visible response."

const CONTINUE_AFTER_RELOAD =
  "The location reloaded while you were working. The user did not stop the turn or reject the tool use. Continue from where you left off without repeating completed work."

const hasVisibleAssistantOutput = (message: SessionMessage.Assistant) =>
  message.content.some((part) => part.type === "tool" || (part.type === "text" && part.text.trim() !== ""))

/**
 * The built-in tools that change files through FileMutation/FileWrite
 * (`write`, `edit`, `patch` in tool/plugin). A call one of them left `running`
 * when its process died may already have applied its change: the mutation
 * result is only recorded when the call settles, so history cannot prove the
 * file state. Resume therefore settles such a call with the dedicated
 * `tool.interrupted` outcome instead of the generic abort — it warns that the
 * change may already be in effect and must be checked before the call is
 * repeated, and the call is never re-executed automatically. A call still
 * `streaming` never started executing, so it cannot have changed anything and
 * keeps the generic outcome.
 */
const FILE_MUTATION_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "patch"])

const interruptedMutationError = (tool: SessionMessage.AssistantTool) => {
  if (tool.state.status !== "running" || !FILE_MUTATION_TOOLS.has(tool.name)) return undefined
  const filePath = tool.state.input.filePath
  return {
    type: "tool.interrupted",
    message:
      typeof filePath === "string"
        ? `File mutation interrupted, the server was restarted: ${tool.name} (${filePath}). The change may already have been applied to the file; check its current contents before repeating this call.`
        : `File mutation interrupted, the server was restarted: ${tool.name}. The changes may already have been applied; check the current state of the affected files before repeating this call.`,
  }
}

/** How a step ended: whether the turn needs another step, and the link that step's response continues. */
type StepResult = { readonly needsContinuation: boolean; readonly continuation?: SessionStep.ContinuationLink }

type DrainInput = Parameters<Interface["drain"]>[0]

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const models = yield* Model.Service
    const modelTransport = yield* SessionModelTransport.Service
    const db = (yield* Database.Service).db
    const inbox = yield* SessionInbox.Service
    const compaction = yield* SessionCompaction.Service
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const jobs = yield* Job.Service
    const title = yield* SessionTitle.Service
    const steps = yield* SessionStep.make
    const cwd = yield* SessionCwd.make
    const pty = yield* PersistentPty.Service
    const handoff = yield* ServerHandoff.Service
    const repl = yield* CodeModeRepl.Service
    const mediaLimits = yield* MediaLimit.Service
    const signatures = yield* ThinkingSignature.Service
    // Title generation starts once input is visible and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()

    // Completes an assistant whose step never published a terminal, so its row cannot stay open.
    const settleAssistant = (sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID) =>
      bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID,
        error: { type: "aborted", message: "Step interrupted" },
      })

    // Each drain is one turn and starts its own trace, whatever fiber woke it.
    const drain = Effect.fn("SessionRunner.drain", { root: true })(function* (input: DrainInput) {
      const sessionID = input.sessionID
      let continuing = false
      const promotable = input.promotable ?? "input"
      let at: Position = input.at ?? { _tag: "Fresh", forced: false }
      // A step that hit the output token limit with tools left to run ends and continues in the next step; the
      // response's root and chunk index carry over until new input is promoted, including across a Location handoff.
      let stepContinuation: SessionStep.ContinuationLink | undefined = at._tag === "Continue" ? at.link : undefined
      // The step allowance. `at` carries it for a handoff: a mid-turn reset to step 1 always runs
      // that step, which records the next position, before the next handoff can happen.
      let step = at._tag === "Continue" ? at.step : 1
      let entering = true
      // A control can take over a boundary after its step hook ran; the rerun isn't the first step again.
      let hooked = false
      if (at._tag === "Fresh" && !at.forced) {
        const pending = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
        if (pending._tag === "Empty" || pending._tag === "Parked") return DrainResult.Complete()
      }
      yield* plugins.awaitActivation
      yield* settleStaleCompactions(sessionID)
      yield* settleStaleToolCalls(sessionID)

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")(() =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ at })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const pending = yield* inbox.serialized(
                sessionID,
                Effect.gen(function* () {
                  const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                  if (next._tag !== "Control") return next
                  const item = next.item
                  if (item.type === "compaction")
                    yield* bus.publishAll([
                      [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                      [SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: item.id }],
                    ])
                  if (item.type === "move")
                    yield* restore(
                      Effect.gen(function* () {
                        yield* modelTransport.close(sessionID)
                        yield* bus.publishAll([
                          [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                          [SessionEvent.Moved, { sessionID, ...item.payload }],
                        ])
                      }),
                    )
                  return next
                }),
              )
              // Anything but a steer outside a turn starts a fresh one, with a fresh step allowance.
              const steered =
                pending._tag === "Control"
                  ? pending.item.delivery === "steer"
                  : pending._tag === "Promote" && pending.items[0].delivery === "steer"
              if (at._tag !== "Continue" && !steered) {
                entering = true
                step = 1
              }
              // The destination drain picks up unforced: the move itself was this boundary's work.
              if (pending._tag === "Control" && pending.item.type === "move")
                return DrainResult.Moved({ at: at._tag === "Fresh" ? { _tag: "Fresh", forced: false } : at })
              if (pending._tag === "Control") {
                const inputID = pending.item.id
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    yield* plugins.awaitActivation
                    const selected = yield* context.select(sessionID)
                    const model = yield* context.resolveModel(selected.session, {
                      kind: "compaction",
                      agent: selected.agent.id,
                    })
                    // Preview updates without admitting them after the already-delivered compaction marker.
                    const history = yield* SessionHistory.preview(db, sessionID, selected.instructions, model)
                    const result = yield* compaction.compact({
                      reason: "manual",
                      inputID,
                      context: {
                        session: selected.session,
                        agent: selected.agent,
                        tools: selected.tools,
                        model,
                        initial: history.initial,
                        messages: history.messages,
                        messageSeqs: history.messageSeqs,
                      },
                    })
                    if (result.status === "completed") mediaLimits.clearSession(sessionID)
                    return result
                  }).pipe(
                    Effect.catch((error) =>
                      bus.publish(SessionEvent.Compaction.Failed, {
                        sessionID,
                        reason: "manual",
                        inputID,
                        error: toSessionError(error),
                      }),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                continue
              }
              if ((at._tag === "BetweenTurns" || (at._tag === "Fresh" && !at.forced)) && pending._tag !== "Promote") {
                // Control-only drains such as a manual compaction never ran the model, so they skip the hook.
                if (pending._tag === "Parked" || at._tag !== "BetweenTurns") return DrainResult.Complete()
                // The Session would go idle; a plugin may admit input to keep this execution working.
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                if (!(yield* SessionInbox.has(db, sessionID, "input"))) return DrainResult.Complete()
                continue
              }
              const ready = yield* restore(
                Effect.gen(function* () {
                  const selected = yield* prepareContext(sessionID)
                  // Before the prompt this step delivers, so taking back an interrupted prompt still finds it unanswered.
                  yield* recordStep(
                    sessionID,
                    !hooked && (at._tag === "Fresh" || (at._tag === "BetweenTurns" && !steered)),
                  )
                  hooked = true
                  // Delivery re-plans after preparation; only a fresh turn's entry may take a queued prompt.
                  const promoted = yield* inbox.promote(
                    sessionID,
                    entering && at._tag !== "Continue" ? promotable : "steer",
                  )
                  // A control admitted during context preparation owns this boundary.
                  if (promoted === undefined) return undefined
                  // Resolves the primary model first, so an unavailable model fails before any title request.
                  const loaded = yield* loadContext(selected)
                  if (promoted > 0 && !selected.session.parentID && SessionTitle.isUntitled(selected.session))
                    yield* FiberMap.run(titles, sessionID, title.generate(sessionID), {
                      onlyIfMissing: true,
                    })
                  if (promoted > 0) step = 1
                  return { _tag: "Ready" as const, context: loaded, promoted }
                }),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      while (true) {
        const next = yield* advanceToStep()
        if (next._tag !== "Ready") return next
        hooked = false
        // Promoted input starts a new response; only a tool-driven step continuation keeps the link.
        if (next.promoted > 0) stepContinuation = undefined
        const completed: StepResult = yield* runStep(
          next.context,
          step,
          input.interruption,
          input.stopReason,
          stepContinuation,
        )
        continuing = completed.needsContinuation
        stepContinuation = completed.continuation
        step++
        at = continuing ? { _tag: "Continue", step, link: stepContinuation } : { _tag: "BetweenTurns" }
        entering = false
      }
    })

    // Hook output is context, not input: written straight to history, so it never wakes the session or counts as a prompt.
    const recordStep = Effect.fn("SessionRunner.recordStep")(function* (sessionID: SessionSchema.ID, first: boolean) {
      const event = yield* hooks.trigger("session", "experimental.step", { sessionID, first, messages: [] })
      yield* Effect.forEach(event.messages, (item) =>
        bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: item.text,
          description: item.description,
          metadata: item.metadata,
        }),
      )
      return event.messages.length > 0
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (sessionID: SessionSchema.ID) {
      // Plugins can reload mid-turn; each step and retry must read the settled agents, models and skills.
      yield* plugins.awaitActivation
      const selected = yield* context.select(sessionID)
      // A blocked initial instruction baseline must leave admitted input pending.
      yield* InstructionState.prepare(db, bus, selected.instructions, sessionID)
      return selected
    })

    const loadContext = Effect.fn("SessionRunner.loadContext")(function* (
      selected: SessionContext.Selection,
      chosen?: SessionContext.Loaded["model"],
    ) {
      const loaded = yield* context.load(selected, chosen)
      if (selected.replModeKey !== undefined && CodeModeRepl.needsEmptyNotice(loaded.messages)) {
        if (yield* repl.isEmpty(db, selected.session.id, selected.replModeKey)) {
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID: selected.session.id,
            text: CodeModeRepl.EMPTY_NOTICE,
            description: "Code Mode REPL reset",
            metadata: { notice: CodeModeRepl.NOTICE_KIND },
          })
          // The reload resolves again, so hand back the probe claim this load will not spend (#1478).
          if (!chosen) SessionRunnerModel.releaseProbe(loaded.model)
          return yield* context.load(selected, chosen)
        }
      }
      return loaded
    })

    /** Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. */
    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      first: SessionContext.Loaded,
      step: number,
      interruption: DrainInput["interruption"],
      stopReason: DrainInput["stopReason"],
      continuation?: SessionStep.ContinuationLink,
    ) {
      const sessionID = first.session.id
      let assistantMessageID = SessionMessage.ID.create()
      // Set once this step's response has been continued after an output token limit. Every later chunk names the
      // attempt that started the response, so a turn's tokens and cost can be read as one figure. A step that
      // continues a previous step's truncated response starts from that link.
      let continuationOf: SessionMessage.ID | undefined = continuation?.of
      let continuationIndex = continuation?.index ?? 0
      // A routed step keeps one budget even when it reloads the route or starts a new assistant
      // message after partial output. Bare models retain their separate offline retry policy.
      let routeBudget: SessionRunnerRetry.RouteBudget | undefined = first.model.routing
        ? SessionRunnerRetry.routeBudget()
        : undefined
      if (routeBudget) yield* routeBudget.start
      let retryAssistant: SessionMessage.ID | undefined
      const withinBudget = <A, E, R>(effect: Effect.Effect<A, E, R>, model?: SessionRunnerModel.Resolved) =>
        routeBudget?.within(effect).pipe(
          Effect.tapError((failure) =>
            failure instanceof StepFailedError
              ? Effect.gen(function* () {
                  SessionRunnerModel.releaseProbe(model)
                  if (retryAssistant === assistantMessageID)
                    yield* bus.publish(SessionEvent.Step.Failed, {
                      sessionID,
                      assistantMessageID,
                      error: failure.error,
                    })
                })
              : Effect.void,
          ),
        ) ?? effect
      // The per-leg retry bound is the route's own per-target attempt budget when
      // the model resolved through a route (code#9549): the route's `attempts`
      // counts the first attempt, the retry policy counts retries after it, and
      // the policy's own constants cap whatever a route states.
      //
      // The policy is rebuilt for every leg (#2991): its counters are cumulative
      // WHILE a leg is being asked, and an earlier leg's spent retries must not
      // eat the next target's own budget. A routed step under a lossy link
      // otherwise ended after one same-target retry plus one failover request,
      // because the single `attempts - 1` grant was shared by every member.
      const makeRetry = (model: SessionContext.Loaded["model"]) =>
        SessionRunnerRetry.make(bus, sessionID, {
          maxRetries: model.routing?.attempts === undefined ? undefined : Math.max(0, model.routing.attempts - 1),
        })
      let retry = yield* makeRetry(first.model)
      let initial: SessionContext.Loaded | undefined = first
      // Tier chooser (#2384 slice 2): a step that resolved without a route
      // under a hosted session asks the user before provider spend. The
      // directive goes in as a synthetic message and the context reloads
      // below, so this step's own request already carries it. The wiring
      // latches per session and stays inert without the render tool, a
      // bare route, or executable tiered models in the plan store; a store that
      // cannot be read must not break the step either.
      const toolNames = first.tools.definitions.map((tool) => tool.name)
      const unattended = Permission.Policy.isActionDenied(
        Permission.Policy.fromRules(Permission.effectiveRules(first.agent.info.permissions, first.session)),
        "question",
      )
      const catalog =
        !unattended &&
        first.model.routing === undefined &&
        SessionRunnerRenderCard.hasRenderTool(toolNames) &&
        !SessionRunnerRenderWiring.chooserAsked(sessionID)
          ? yield* models.catalog()
          : []
      const chooserDirective = (() => {
        try {
          return SessionRunnerRenderWiring.chooserDirective({
            sessionID,
            toolNames,
            routeBare: first.model.routing === undefined,
            catalog,
            unattended,
          })
        } catch {
          return undefined
        }
      })()
      if (chooserDirective !== undefined) {
        yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: chooserDirective })
        initial = undefined
      }
      // Render answers (#2384, PR #2452 review F2/F3): a tier choice or
      // a quota-fallback answer recorded by the previous step's render
      // tap takes effect before this step's request is prepared. A
      // model choice (or a quota switch, resolved through the plan
      // store) is published as ModelSelected — the same event the
      // session service's switchModel publishes, with the previous
      // model — and the context reloads so this step resolves the new
      // model. A quota wait sleeps until the wall's reset. A pending
      // application that cannot be applied must not break the step.
      const pendingRender = (() => {
        try {
          return SessionRunnerRenderWiring.takePendingApplication(sessionID)
        } catch {
          return undefined
        }
      })()
      if (pendingRender !== undefined) {
        const renderModelKey =
          pendingRender.modelChoice?.model ??
          (pendingRender.instruction?.kind === "switch"
            ? (() => {
                try {
                  return SessionRunnerRenderWiring.modelForProviderTier(
                    ModelPlan.readStore(),
                    pendingRender.instruction.providerID,
                    pendingRender.instruction.tier,
                  )
                } catch {
                  return undefined
                }
              })()
            : undefined)
        if (renderModelKey !== undefined) {
          const separator = renderModelKey.indexOf("/")
          if (separator > 0) {
            yield* bus.publish(SessionEvent.ModelSelected, {
              sessionID,
              model: Model.Ref.make({
                providerID: Provider.ID.make(renderModelKey.slice(0, separator)),
                id: Model.ID.make(renderModelKey.slice(separator + 1)),
              }),
              previous: first.session.model,
            })
            initial = undefined
          }
        }
        if (pendingRender.instruction?.kind === "wait" && pendingRender.instruction.until !== undefined) {
          const waitMs = pendingRender.instruction.until - Date.now()
          if (waitMs > 0) yield* Effect.sleep(Duration.millis(waitMs))
        }
      }
      let recoverOverflow = true
      let mediaRecoveries = MAX_MEDIA_RECOVERIES
      let recoverSignature = true
      let recoverContinuation = true
      let retryAttempt: number | undefined
      // The route member a ContinueOn outcome chose: the next step loads on it rather than resolving again.
      let continueOn: SessionContext.Loaded["model"] | undefined
      let compactedSinceStep = false
      while (true) {
        // Reuse boundary preparation once; retries refresh context without delivering more input.
        const checked =
          initial ??
          (yield* withinBudget(
            prepareContext(sessionID).pipe(
              Effect.flatMap((selection) =>
                retryAttempt === undefined ? loadContext(selection, continueOn) : context.load(selection, continueOn),
              ),
            ),
            continueOn,
          ))
        initial = undefined
        const checkedEstimate = SessionCompaction.estimatePrompt(checked)
        const compacted = yield* withinBudget(
          compaction.compact({ reason: "auto", context: checked, estimate: checkedEstimate }),
          checked.model,
        )
        if (compacted.status === "failed") return yield* new StepFailedError({ error: compacted.error })
        if (compacted.status === "completed") {
          mediaLimits.clearSession(sessionID)
          assistantMessageID = SessionMessage.ID.create()
          continuationOf = undefined
          continuationIndex = 0
          compactedSinceStep = true
          continue
        }
        // Only once the check has passed, so what the hook records can't start another compaction.
        const recorded = compactedSinceStep && (yield* recordStep(sessionID, false))
        // The reload resolves again, so the checked member hands back the probe claim it will not spend (#1478).
        if (recorded && !continueOn) SessionRunnerModel.releaseProbe(checked.model)
        const loaded = recorded
          ? yield* withinBudget(
              prepareContext(sessionID).pipe(Effect.flatMap((selection) => context.load(selection, continueOn))),
              continueOn,
            )
          : checked
        compactedSinceStep = false
        const estimate = loaded === checked ? checkedEstimate : SessionCompaction.estimatePrompt(loaded)
        yield* compaction.precompute(Effect.succeed(loaded), estimate)
        continueOn = undefined
        const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
        const endsTurnTool =
          (yield* flags.enabled("codemode_agents")) &&
          CodeModeAgents.sessionMarker(loaded.session.id, loaded.session.metadata)?.structured === true
            ? CodeModeAgents.OUTPUT_TOOL
            : undefined
        // The request depends on the model (system prompt, provider options), so a hedge to another
        // target of the route is prepared separately rather than reusing this one.
        const prepareFor = (model: SessionContext.Loaded["model"]) => {
          const transcript = SessionModelRequest.baseTranscript({
            agent: loaded.agent.info,
            model,
            initial: loaded.initial,
            messages: loaded.messages,
            attachmentPaths: loaded.attachmentPaths,
            ...(loaded.added ? { added: { tools: loaded.added, at: SessionSide.ownStart(loaded.messages) } } : {}),
          })
          return context.request
            .primary({
              session: loaded.session,
              agent: loaded.agent.id,
              model,
              tools: loaded.tools,
              added: loaded.added,
              system: transcript.system,
              messages: stepLimitReached
                ? [
                    ...transcript.messages,
                    Message.assistant(
                      endsTurnTool === undefined
                        ? MAX_STEPS_PROMPT
                        : `This is your last step: only ${endsTurnTool} will run. Call ${endsTurnTool} now with your result.`,
                    ),
                  ]
                : transcript.messages,
              messageSeqs: loaded.messageSeqs,
              webSocket: "session",
              inputTokens: estimate,
            })
            .pipe(
              // The hook event holds every message from before images are bounded, screenshots included, and is a
              // separate copy once a plugin hook has rewritten it. The step and its tool callbacks live as long as the
              // slowest tool, so they keep only what they use.
              Effect.map((prepared) => ({
                request: prepared.request,
                options: prepared.options,
                context: prepared.context,
                retry: prepared.retry,
                // A tool call can arrive during a reload; its permission check reads the session's agent.
                executeTool: (call: Parameters<typeof prepared.executeTool>[0]) =>
                  plugins.awaitActivation.pipe(Effect.andThen(prepared.executeTool(call))),
              })),
            )
        }
        const prepared = yield* withinBudget(prepareFor(loaded.model), loaded.model)
        const activeCwd = yield* cwd.current(sessionID)
        if (loaded.model.routing && !routeBudget) {
          routeBudget = SessionRunnerRetry.routeBudget()
          yield* routeBudget.start
        }
        const outcome = yield* Effect.scoped(
          steps.attempt({
            routeBudget,
            isLocationClosed: lifecycle.isClosed,
            interruption,
            stopReason,
            handoffPrepared: () => pty.handoffPrepared() || handoff.active(),
            sessionID,
            assistantMessageID,
            ...(continuationOf === undefined ? {} : { continuation: { of: continuationOf, index: continuationIndex } }),
            agent: loaded.agent.id,
            model: loaded.model,
            toolNames: loaded.tools.definitions.map((tool) => tool.name),
            ...(loaded.model.membership ? { membership: loaded.model.membership } : {}),
            prepared,
            estimatedInputTokens: SessionCompaction.estimateContext(loaded),
            prepareFor,
            ...(endsTurnTool === undefined ? {} : { endsTurnTool }),
            ...(stepLimitReached ? { lastStep: true } : {}),
            hasBackgroundWork: (yield* SessionBackground.outstanding(jobs, store, sessionID)).length > 0,
            retryAttempt,
            retry: (cause, error, proposed) =>
              retry.decide({
                cause,
                error,
                agent: loaded.agent.id,
                model: loaded.model.ref,
                hook: prepared.retry,
                retry: proposed,
              }),
            recoverContinuation,
            recoverOverflow: Effect.suspend(() =>
              recoverOverflow
                ? compaction
                    .compact({ reason: "overflow", context: loaded, estimate })
                    .pipe(Effect.map((result) => result.status === "completed"))
                : Effect.succeed(false),
            ),
            recoverMedia: (failure, request) =>
              Effect.sync(() => {
                if (mediaRecoveries <= 0) return false
                const media = SessionModelRequest.measureMedia(request.messages)
                if (failure.reason._tag === "MediaLimit") {
                  const detail = [failure.message, failure.reason.body]
                    .filter((v): v is string => Boolean(v))
                    .join("\n")
                  return mediaLimits.recordCountFailure(sessionID, loaded.model, detail, media.counts)
                }
                return mediaLimits.recordPayloadFailure(sessionID, loaded.model, media.bytes)
              }),
            recoverSignature: Effect.sync(() => {
              if (!recoverSignature) return false
              signatures.reject(loaded.model)
              return true
            }),
          }),
        ).pipe(Effect.provideService(Environment.CurrentWorkingDirectory, activeCwd))
        retryAttempt = undefined
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Completed: Effect.fnUntraced(function* (outcome) {
            // The Session is about to go idle, which leaves the background summary time to finish.
            if (!outcome.needsContinuation && loaded.model.compaction?.type !== "native")
              yield* compaction.precompute(
                // Reuse the warm runner history cache (evicted on drain exit) instead of reloading from SQLite,
                // and refresh attachmentPaths so newly decoded FileAttachment instances stay mapped.
                SessionHistory.entriesForRunner(db, sessionID, undefined, loaded.model).pipe(
                  Effect.flatMap(({ entries }) => {
                    const messages = entries.map((entry) => entry.message)
                    return context
                      .attachmentPaths(messages)
                      .pipe(Effect.map((attachmentPaths) => ({ ...loaded, messages, attachmentPaths })))
                  }),
                ),
              )
            const result: StepResult = { needsContinuation: outcome.needsContinuation }
            return result
          }),
          Reloaded: Effect.fn("SessionRunner.continueReload")(function* () {
            yield* bus.publish(SessionEvent.Synthetic, {
              sessionID,
              text: CONTINUE_AFTER_RELOAD,
              description: "Continuing after reload",
              metadata: { notice: "reload" },
            })
            const continued: StepResult = { needsContinuation: true }
            return continued
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            retryAssistant = outcome.freshAssistant ? undefined : assistantMessageID
            const exhausted = routeBudget && (yield* routeBudget.exhausted(outcome.decision.delay))
            if (exhausted) {
              if (!outcome.freshAssistant)
                yield* bus.publish(SessionEvent.Step.Failed, { sessionID, assistantMessageID, error: exhausted })
              return yield* new StepFailedError({ error: exhausted })
            }
            retryAttempt = outcome.decision.attempt
            yield* withinBudget(
              retry.wait({
                decision: outcome.decision,
                error: outcome.error,
                assistantMessageID,
              }),
            ).pipe(
              Effect.onInterrupt(() =>
                outcome.freshAssistant || interruption?.() === "shutdown"
                  ? Effect.void
                  : settleAssistant(sessionID, assistantMessageID),
              ),
            )
            if (outcome.freshAssistant) {
              assistantMessageID = SessionMessage.ID.create()
              continuationOf = undefined
              continuationIndex = 0
            }
          }),
          Failover: Effect.fnUntraced(function* (outcome) {
            yield* modelTransport.close(sessionID)
            // The next target gets its own retry budget (#2991): the policy's
            // counters are per leg, not per step.
            retry = yield* makeRetry(outcome.model)
            initial = { ...loaded, model: outcome.model }
          }),
          QuotaWall: Effect.fnUntraced(function* (outcome) {
            if (
              Permission.Policy.isActionDenied(
                Permission.Policy.fromRules(Permission.effectiveRules(loaded.agent.info.permissions, loaded.session)),
                "question",
              )
            ) {
              SessionRunnerRenderWiring.clearWall(sessionID)
              yield* bus.publish(SessionEvent.Synthetic, {
                sessionID,
                text: `Quota fallback is unavailable in this unattended session: ${outcome.wall.providerID}/${outcome.wall.modelID}. No interactive card was offered; the step failed with its original quota error.`,
              })
              return yield* new StepFailedError({ error: outcome.error })
            }
            // Quota fallback (#2384 slice 3): direct the next step to
            // render the quota fallback card, and continue the turn into
            // it. When the plan store cannot supply the card's actions,
            // the step keeps its original bare-error ending.
            const directive = (() => {
              try {
                return SessionRunnerRenderWiring.wallDirective(sessionID, outcome.wall)
              } catch {
                // A directive that cannot even be built leaves no
                // card, so the offered wall must not stay latched
                // (#2468, the wallDirective undefined path).
                SessionRunnerRenderWiring.clearWall(sessionID)
                return undefined
              }
            })()
            if (directive === undefined) return yield* new StepFailedError({ error: outcome.error })
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: directive })
            const continued: StepResult = { needsContinuation: true }
            return continued
          }),
          ContinueOn: Effect.fnUntraced(function* (outcome) {
            // A different member answers next, so no wait: the failed one is not asked again.
            yield* modelTransport.close(sessionID)
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_INCOMPLETE_STREAM })
            assistantMessageID = SessionMessage.ID.create()
            continuationOf = undefined
            continuationIndex = 0
            // The member that answers this continuation is a new leg of its own
            // (#2991): give it its own retry budget rather than the failed
            // member's spent one.
            retry = yield* makeRetry(outcome.model)
            continueOn = outcome.model
          }),
          OutputLimit: Effect.fn("SessionRunner.continueOutputLimit")(function* (outcome) {
            // The current response is included. User input or any other finish breaks the streak.
            const recent = yield* db
              .select({
                type: SessionMessageTable.type,
                finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
              })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, sessionID),
                  inArray(SessionMessageTable.type, ["user", "assistant"]),
                ),
              )
              .orderBy(desc(SessionMessageTable.seq))
              .limit(3)
              .all()
              .pipe(Effect.orDie)
            const exhausted =
              recent.length === 3 && recent.every((row) => row.type === "assistant" && row.finish === "length")
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "output-limit",
                  message: "Response still truncated after two output token limit continuations",
                },
              })
            if (outcome.needsContinuation)
              return {
                needsContinuation: true,
                continuation: { of: continuationOf ?? assistantMessageID, index: continuationIndex + 1 },
              }
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_OUTPUT_LIMIT })
            continuationOf ??= assistantMessageID
            continuationIndex++
            assistantMessageID = SessionMessage.ID.create()
          }),
          EmptyResponse: Effect.fn("SessionRunner.continueEmptyResponse")(function* () {
            // The current response is included. User input or any step with visible output breaks the streak.
            const recent = (yield* store.context(sessionID))
              .filter((message) => message.type === "user" || message.type === "assistant")
              .slice(-3)
            const exhausted =
              recent.length === 3 &&
              recent.every(
                (message) =>
                  message.type === "assistant" &&
                  (message.finish === "stop" || message.finish === "tool-calls") &&
                  !hasVisibleAssistantOutput(message),
              )
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "empty-response",
                  message: "Response remained empty after two continuations",
                },
              })
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_EMPTY_RESPONSE })
            assistantMessageID = SessionMessage.ID.create()
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            mediaLimits.clearSession(sessionID)
            assistantMessageID = SessionMessage.ID.create()
            continuationOf = undefined
            continuationIndex = 0
            compactedSinceStep = true
          }),
          TrimMedia: Effect.fnUntraced(function* () {
            mediaRecoveries--
          }),
          RequireSignature: Effect.fnUntraced(function* () {
            recoverSignature = false
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
          }),
        })
        if (completed !== undefined) return completed
      }
    })

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      for (const row of rows) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: message.reason,
          inputID: message.id,
          error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
        })
      }
    })

    const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* SessionHistory.incompleteAssistants(db, sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
          const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
          const childID =
            tool.name === "subagent" && typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined
          const error = interruptedMutationError(tool) ?? {
            type: "aborted",
            message: `Tool execution interrupted, the server was restarted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
          }
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            ...SessionFleetContext.stamp(sessionID),
            assistantMessageID: message.id,
            id: tool.id,
            error,
            ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
            executed: tool.executed === true,
          })
        }
        yield* settleAssistant(sessionID, message.id)
      }
    })

    return Service.of({
      drain: (input) =>
        drain(input).pipe(
          // Stopping the Session stops its background summary too, which would otherwise keep retrying the provider.
          Effect.onInterrupt(() =>
            input.interruption?.() === "user" ? compaction.cancel(input.sessionID) : Effect.void,
          ),
          Effect.ensuring(SessionHistory.evict(db, input.sessionID)),
          Effect.annotateSpans("session.id", input.sessionID),
        ),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    LocationLifecycle.node,
    Environments.node,
    aiClient,
    SessionContext.node,
    Model.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionInbox.node,
    SessionCompaction.node,
    Plugin.node,
    PluginHooks.node,
    Job.node,
    SessionTitle.node,
    MediaLimit.node,
    ThinkingSignature.node,
    Snapshot.node,
    PersistentPty.node,
    ServerHandoff.node,
    CodeModeRepl.node,
    ToolOutput.node,
    Database.node,
  ],
})
