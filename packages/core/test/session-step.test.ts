import { describe, expect } from "bun:test"
import { ai, AIError, HttpRateLimitDetails, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { EventTable } from "@opencode/core/event/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import type { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { SessionStep } from "@opencode/core/session/runner/step"
import { StepFailedError } from "@opencode/core/session/error"
import { Model } from "@opencode/core/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Permission } from "@opencode/core/permission"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { ToolOutput } from "@opencode/core/tool-output"
import { Money } from "@opencode/schema/money"
import { ModelRoute } from "@opencode/core/model-route"
import { ModelRouteAutonomy } from "@opencode/core/model-route-autonomy"
import { ModelRouteLog } from "@opencode/core/model-route-log"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Stream } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node, FileAccess.node]),
      [
        Bus.node.replace(Bus.configured({ persist: true })),
        Location.node.replace(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make("/project") }))),
      ],
    ),
    TestLLM.layer(),
  ),
)

it.effect("does not bypass an exhausted route budget after membership gate failure", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-budget-gate",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      {
        capabilities,
        cost: [],
        limit: { context: 100_000, output: 1_000 },
      },
    )
    const model = {
      ...SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost: [],
        limit: { context: 100_000, output: 1_000 },
        routing: {
          routeID: Model.ID.make("budget-gate"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => Effect.die("budget exhaustion must not resolve a fallback"),
        },
      }),
      membership: { providerID: "openai" },
    }
    const budgetError = { type: "retry-budget-exhausted", message: "route budget exhausted" } as const
    const routeBudget: SessionRunnerRetry.RouteBudget = {
      start: Effect.void,
      exhausted: () => Effect.succeed(budgetError),
      within: () => Effect.fail(new StepFailedError({ error: budgetError })),
      stream: (source) => source,
    }

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        routeBudget,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* llm.requests()).toHaveLength(0)
  }),
)

for (const fixture of [
  { finish: "stop", lastStep: false, reportedCost: undefined },
  { finish: "content-filter", lastStep: false, reportedCost: undefined },
  { finish: "stop", lastStep: true, reportedCost: undefined },
  { finish: "stop", lastStep: false, reportedCost: 0 },
  { finish: "stop", lastStep: false, reportedCost: 0.75 },
] as const) {
  it.effect(
    `settles ${fixture.finish} on ${fixture.lastStep ? "last" : "regular"} step and reported cost ${fixture.reportedCost ?? "absent"}`,
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const llm = yield* TestLLM.Test
        const attempts: ModelRouteLog.Attempt[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            ModelRouteLog.setSink((event) => {
              if (event.kind === "attempt") attempts.push(event.row)
            }),
          ),
          () => Effect.sync(() => ModelRouteLog.setSink(undefined)),
        )
        const sessionID = Session.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        const start = Snapshot.ID.make("before")
        const end = Snapshot.ID.make("after")
        const files = [RelativePath.make("changed.ts")]
        let captures = 0
        let executions = 0
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(
            Layer.mock(Snapshot.Service)({
              capture: () => Effect.sync(() => (captures++ === 0 ? start : end)),
              files: (input) => {
                expect(input).toEqual({ from: start, to: end })
                return Effect.succeed(files)
              },
            }),
          ),
        )
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .run()
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "step",
            directory: "/project",
            version: "test",
          })
          .run()
        const model = SessionRunnerModel.resolved(
          languageModel({
            id: "test-model",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 100_000, output: 1_000 },
            cost: [
              {
                input: Money.USDPerMillionTokens.make(1),
                output: Money.USDPerMillionTokens.make(2),
                cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
              },
            ],
          },
        )
        yield* llm.push(
          TestLLM.complete(
            {
              reason: fixture.finish,
              usage: {
                cost:
                  fixture.reportedCost === undefined ? undefined : { usd: fixture.reportedCost, source: "provider" },
                inputTokens: 15,
                outputTokens: 6,
                nonCachedInputTokens: 10,
                cacheReadInputTokens: 3,
                cacheWriteInputTokens: 2,
                reasoningTokens: 2,
              },
            },
            StreamEvent.toolCall({ id: "call-test", name: "test", input: {} }),
          ),
        )
        const result = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID,
            assistantMessageID,
            agent: Agent.defaultID,
            model,
            prepared: {
              retry: () => Effect.void,
              request: ai.request({ model: model.model, prompt: "Run one tool" }),
              options: {},
              executeTool: () =>
                Effect.sync(() => {
                  executions++
                  return { content: [{ type: "text", text: "Completed tool" }] }
                }),
            },
            lastStep: fixture.lastStep,
            retry: (_cause, _error, retry) =>
              Effect.succeed(retry ? { retry: true, attempt: 2, delay: 0 } : { retry: false }),
            recoverContinuation: true,
            recoverOverflow: Effect.succeed(false),
            recoverSignature: Effect.succeed(false),
          })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(fixture.finish === "stop")
        expect(executions).toBe(fixture.lastStep ? 0 : 1)
        if (Exit.isSuccess(result))
          expect(result.value).toEqual(SessionStep.Outcome.Completed({ needsContinuation: !fixture.lastStep }))
        expect(yield* llm.requests()).toHaveLength(1)
        expect(captures).toBe(2)
        const [message] = yield* SessionHistory.withParts(
          db,
          yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
        )
        expect(message?.data).toMatchObject({
          finish: fixture.finish,
          tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
          snapshot: { start, end, files },
          content: [{ type: "tool", state: { status: fixture.lastStep ? "error" : "completed" } }],
        })
        // Oracle: endpoint USD is authoritative (including zero); otherwise the
        // independent token/price dot product is $0.0000233 for this fixture.
        const expectedCost = fixture.reportedCost ?? 0.0000233
        expect(message?.data).toHaveProperty("cost", expect.closeTo(expectedCost, 10))
        expect(attempts).toHaveLength(1)
        expect(attempts[0]?.cost_usd).toBeCloseTo(expectedCost, 10)
        const events = yield* db
          .select({ type: EventTable.type })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, sessionID))
          .orderBy(asc(EventTable.seq))
          .all()
        const types = events.map((event) => event.type)
        const terminal = fixture.finish === "stop" ? "session.step.ended.1" : "session.step.failed.1"
        expect(types.filter((type) => type === "session.step.streamed.1")).toHaveLength(1)
        expect(types.filter((type) => type === terminal)).toHaveLength(1)
        expect(types.indexOf("session.step.streamed.1")).toBeLessThan(types.indexOf(terminal))
        expect(types.indexOf(fixture.lastStep ? "session.tool.failed.2" : "session.tool.success.2")).toBeLessThan(
          types.indexOf(terminal),
        )
      }),
  )
}

it.effect("fails over a routed request before any output is committed", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(
        new AIError({ reason: new AIError.Provider({ problem: "internal", message: "primary unavailable" }) }),
      ),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

for (const measured of [false, true])
  it.live(
    `hedges to the next target and records the losing leg with ${measured ? "reported usage" : "only a prompt estimate"}`,
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const llm = yield* TestLLM.Test
        ModelRoute.resetHealth()
        const logged: ModelRouteLog.Event[] = []
        ModelRouteLog.setSink((event) => void logged.push(event))
        yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
        const sessionID = Session.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(
            Layer.mock(Snapshot.Service)({
              capture: () => Effect.succeed(undefined),
              files: () => Effect.succeed([]),
            }),
          ),
        )
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .run()
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "route-step",
            directory: "/project",
            version: "test",
          })
          .run()

        const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
        const cost = [
          {
            input: Money.USDPerMillionTokens.make(1),
            output: Money.USDPerMillionTokens.make(2),
            cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
          },
        ]
        const limit = { context: 100_000, output: 1_000 }
        const primary = SessionRunnerModel.resolved(
          languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
          { capabilities, cost, limit },
        )
        const fallback = SessionRunnerModel.resolved(
          languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
          { capabilities, cost, limit },
        )
        let fallbackCalls = 0
        const model = SessionRunnerModel.resolved(primary.model, {
          capabilities,
          cost,
          limit,
          routing: {
            routeID: Model.ID.make("smart-slow"),
            target: primary.ref,
            attempts: 1,
            policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
            hedgeAfterMs: 60,
            fallback: () => {
              fallbackCalls++
              return Effect.succeed(fallback)
            },
          },
        })
        yield* llm.push(
          TestLLM.hangAfter(
            ...(measured
              ? TestLLM.complete({
                  reason: "stop",
                  usage: { inputTokens: 100, nonCachedInputTokens: 100, outputTokens: 2 },
                })
              : []),
          ),
        )
        yield* llm.push(TestLLM.textWithUsage("from the hedge", "t1", 3))

        const result = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID,
            assistantMessageID,
            agent: Agent.defaultID,
            model,
            prepared: {
              retry: () => Effect.void,
              request: ai.request({ model: model.model, prompt: "Check the service" }),
              options: {},
              executeTool: () => Effect.die("not used"),
            },
            retry: (_cause, _error, retry) =>
              Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
            estimatedInputTokens: 1_234,
            prepareFor: (next) =>
              Effect.succeed({
                retry: () => Effect.void,
                request: ai.request({ model: next.model, prompt: "Check the service" }),
                options: {},
                executeTool: () => Effect.die("not used"),
              }),
            recoverContinuation: true,
            recoverOverflow: Effect.succeed(false),
            recoverSignature: Effect.succeed(false),
          })
          .pipe(Effect.exit)

        expect(Exit.isSuccess(result)).toBe(true)
        if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Completed")
        const requests = yield* llm.requests()
        expect(requests).toHaveLength(2)
        expect(String(requests[1].model.id)).toBe("backup")
        // The slow primary is counted as slow but not cooled by a single miss.
        expect(ModelRoute.coolingDown(primary.ref)).toBe(false)
        expect(fallbackCalls).toBe(1)
        // The cancelled primary counts once; the prompt estimate is a fallback only.
        expect(ModelRoute.usageOf(primary.ref).day).toEqual({ requests: 1, tokens: measured ? 102 : 1_234 })
        const attempts = logged.flatMap((event) => (event.kind === "attempt" ? [event.row] : []))
        expect(attempts.map((row) => row.outcome)).toEqual(["hedged-out", "success"])
        expect(ModelRoute.usageOf(fallback.ref).day).toEqual({ requests: 1, tokens: 3 })
        const lost = attempts.find((row) => row.outcome === "hedged-out")
        expect(lost).toMatchObject({
          provider_id: "openai",
          model_id: "primary",
          tokens_input: measured ? 100 : 1_234,
          tokens_estimated: !measured,
          pricing_evidence: { catalog: cost },
        })
        expect(lost?.cost_usd).toBe(measured ? 0.000104 : undefined) // 100 × $1/M + 2 × $2/M.
        expect(lost?.tokens_output).toBe(measured ? 2 : undefined)
        expect(lost?.pricing_evidence?.usage).toHaveLength(measured ? 1 : 0)
        expect(attempts.find((row) => row.outcome === "success")).toMatchObject({
          provider_id: "anthropic",
          model_id: "backup",
          tokens_estimated: false,
        })
        // The race itself is named before either leg answers.
        const starts = logged.flatMap((event) =>
          event.kind === "decision" && event.row.reason === "hedge-started" ? [event.row] : [],
        )
        expect(starts).toHaveLength(1)
        expect(starts[0]).toMatchObject({
          selection: "hedge-race",
          candidates: ["openai/primary", "anthropic/backup"],
        })
      }),
  )

it.live("a capped primary hedges to the next target when it stays silent, and gate and hedge slots release", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const logged: ModelRouteLog.Event[] = []
    ModelRouteLog.setSink((event) => void logged.push(event))
    // Both providers declare membership caps, registered for this test's
    // Location ("/project") the way the model-routes plugin registers them.
    const offMembershipLimits = ModelRoute.onMembershipLimits(
      () => ({ concurrent: 10, requestsPerMinute: 100 }),
      "/project",
    )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        ModelRouteLog.setSink(undefined)
        offMembershipLimits()
      }),
    )
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = {
      ...SessionRunnerModel.resolved(languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }), {
        capabilities,
        cost,
        limit,
      }),
      membership: { providerID: "anthropic" },
    }
    let fallbackCalls = 0
    const model = {
      ...SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("smart-slow-capped"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          hedgeAfterMs: 60,
          fallback: () => {
            fallbackCalls++
            return Effect.succeed(fallback)
          },
        },
      }),
      membership: { providerID: "openai" },
    }
    yield* llm.push(TestLLM.hangAfter())
    yield* llm.push(TestLLM.text("from the hedge", "t1"))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        estimatedInputTokens: 1_234,
        prepareFor: (next) =>
          Effect.succeed({
            retry: () => Effect.void,
            request: ai.request({ model: next.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Completed")
    const requests = yield* llm.requests()
    expect(requests).toHaveLength(2)
    expect(String(requests[1].model.id)).toBe("backup")
    expect(fallbackCalls).toBe(1)
    const starts = logged.flatMap((event) =>
      event.kind === "decision" && event.row.reason === "hedge-started" ? [event.row] : [],
    )
    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({
      selection: "hedge-race",
      candidates: ["openai/primary", "anthropic/backup"],
    })
    // The composed attempt released both slots when it settled: the primary's
    // gate slot and the hedge leg's own slot (#2383).
    expect(ModelRoute.membershipSnapshot("openai").inFlight).toBe(0)
    expect(ModelRoute.membershipSnapshot("anthropic").inFlight).toBe(0)
  }),
)

for (const scenario of [
  "pending with usage",
  "pending without usage",
  "winner waiting for snapshot",
  "backup preparing",
  "backup not sent",
  "backup connection refused",
] as const)
  it.effect(`records started requests once and releases hedge slots on cancellation: ${scenario}`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      ModelRoute.resetHealth()
      const attempts: ModelRouteLog.Attempt[] = []
      const stopped = new Set<string>()
      const stoppedAtRecord: boolean[] = []
      ModelRouteLog.setSink((event) => {
        if (event.kind === "attempt") {
          attempts.push(event.row)
          stoppedAtRecord.push(stopped.has(event.row.model_id))
        }
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
      const offMembershipLimits = ModelRoute.onMembershipLimits(
        () => ({ concurrent: 10, requestsPerMinute: 100 }),
        "/project",
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => offMembershipLimits()))
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      const snapshotStarted = yield* Deferred.make<void>()
      const preparing = yield* Deferred.make<void>()
      const backupNotSent = yield* Deferred.make<void>()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () =>
              scenario === "winner waiting for snapshot"
                ? Deferred.succeed(snapshotStarted, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "route-step",
          directory: "/project",
          version: "test",
        })
        .run()

      const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
      const cost = [
        {
          input: Money.USDPerMillionTokens.make(1),
          output: Money.USDPerMillionTokens.make(2),
          cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
        },
      ]
      const limit = { context: 100_000, output: 1_000 }
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      const fallback = {
        ...SessionRunnerModel.resolved(languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }), {
          capabilities,
          cost,
          limit,
        }),
        membership: { providerID: "anthropic" },
      }
      const model = {
        ...SessionRunnerModel.resolved(primary.model, {
          capabilities,
          cost,
          limit,
          routing: {
            routeID: Model.ID.make("smart-slow-capped"),
            target: primary.ref,
            attempts: 1,
            policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
            hedgeAfterMs: 60,
            fallback: () => Effect.succeed(fallback),
          },
        }),
        membership: { providerID: "openai" },
      }
      // Signal on the pull after the fixture's events, so any supplied finish is already observed.
      const primaryReceived = yield* Deferred.make<void>()
      const hedgeReceived = yield* Deferred.make<void>()
      const noSendFailure =
        scenario === "backup not sent" || scenario === "backup connection refused"
          ? new AIError({
              reason: new AIError.Network({
                operation: "request",
                message: "Connection closed before sending",
                ...(scenario === "backup not sent"
                  ? { transport: "websocket", phase: "connect", delivery: "not-sent" }
                  : { transport: "http", code: "ECONNREFUSED" }),
              }),
            })
          : undefined
      yield* llm.push(
        ...[primaryReceived, hedgeReceived].map((received, index) =>
          Stream.concat(
            Stream.fromIterable(
              scenario === "pending with usage" || (scenario === "winner waiting for snapshot" && index === 1)
                ? TestLLM.complete(
                    {
                      reason: "stop",
                      usage: { inputTokens: 5 + index, nonCachedInputTokens: 5 + index, outputTokens: 2 },
                    },
                    ...(scenario === "winner waiting for snapshot" ? [StreamEvent.textStart({ id: "winner" })] : []),
                  )
                : [],
            ),
            noSendFailure && index === 1
              ? Stream.fail(noSendFailure)
              : Stream.fromEffect(Deferred.succeed(received, undefined).pipe(Effect.andThen(Effect.never))),
          ).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                stopped.add(index === 0 ? "primary" : "backup")
              }),
            ),
          ),
        ),
      )

      const routeBudget = SessionRunnerRetry.routeBudget()
      const fiber = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          estimatedInputTokens: 1_234,
          routeBudget: {
            ...routeBudget,
            stream: (source, state) =>
              routeBudget
                .stream(source, state)
                .pipe(
                  Stream.tapError((error) =>
                    error === noSendFailure ? Deferred.succeed(backupNotSent, undefined) : Effect.void,
                  ),
                ),
          },
          prepareFor: (next) =>
            (scenario === "backup preparing"
              ? Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void
            ).pipe(
              Effect.as({
                retry: () => Effect.void,
                request: ai.request({ model: next.model, prompt: "Check the service" }),
                options: {},
                executeTool: () => Effect.die("not used"),
              }),
            ),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit, Effect.forkScoped)

      yield* Deferred.await(primaryReceived)
      yield* TestClock.adjust("60 millis")
      const backupInvoked = scenario !== "backup preparing"
      const backupSent = backupInvoked && !noSendFailure
      yield* Deferred.await(!backupInvoked ? preparing : backupSent ? hedgeReceived : backupNotSent)
      if (scenario === "winner waiting for snapshot") yield* Deferred.await(snapshotStarted)
      expect(yield* llm.requests()).toHaveLength(backupInvoked ? 2 : 1)
      expect(ModelRoute.membershipSnapshot("anthropic").inFlight).toBe(backupInvoked ? 1 : 0)
      expect(ModelRoute.membershipSnapshot("openai").inFlight).toBe(1)
      expect(attempts.map((row) => row.outcome)).toEqual(
        scenario === "winner waiting for snapshot" ? ["hedged-out"] : [],
      )

      yield* Fiber.interrupt(fiber)

      // Oracle (#2417): interruption during SessionHedge.race releases every
      // hedge slot — the account returns to zero in flight instead of
      // leaking the slot for the process lifetime.
      expect(ModelRoute.membershipSnapshot("anthropic").inFlight).toBe(0)
      expect(ModelRoute.membershipSnapshot("openai").inFlight).toBe(0)
      expect(attempts).toHaveLength(backupSent ? 2 : 1)
      expect(stoppedAtRecord).toEqual(backupSent ? [true, true] : [true])
      for (const [index, target] of (backupSent ? [primary, fallback] : [primary]).entries()) {
        const measured =
          scenario === "pending with usage" || (scenario === "winner waiting for snapshot" && index === 1)
        const estimated = scenario === "winner waiting for snapshot" && index === 0
        expect(attempts.find((row) => row.model_id === target.ref.id)).toMatchObject({
          outcome: estimated ? "hedged-out" : "interrupted",
          hedged: true,
          tokens_input: measured ? 5 + index : estimated ? 1_234 : undefined,
          tokens_output: measured ? 2 : undefined,
          tokens_cache_read: measured ? 0 : undefined,
          tokens_estimated: estimated,
          cost_usd: measured ? (9 + index) / 1_000_000 : undefined,
          pricing_evidence: {
            source: measured ? "catalog" : undefined,
            usage: measured ? [{ inputTokens: 5 + index, outputTokens: 2 }] : [],
          },
        })
        expect(ModelRoute.usageOf(target.ref).day).toEqual({
          requests: 1,
          tokens: measured ? 7 + index : estimated ? 1_234 : 0,
        })
      }
      if (!backupSent) expect(ModelRoute.usageOf(fallback.ref).day).toEqual({ requests: 0, tokens: 0 })
    }),
  )

it.live("does not hedge when the first target answers in time", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        hedgeAfterMs: 60,
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(TestLLM.text("from the primary", "t1"))
    yield* llm.push(TestLLM.text("never used", "t2"))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        prepareFor: (next) =>
          Effect.succeed({
            retry: () => Effect.void,
            request: ai.request({ model: next.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Completed")
    expect(yield* llm.requests()).toHaveLength(1)
    expect(fallbackCalls).toBe(0)
  }),
)

it.effect("cools a target that reports an exhausted quota for the quota cooldown", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(TestLLM.failAfter(new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) })))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    const cooldown = ModelRoute.cooldownUntil(primary.ref) - Date.now()
    expect(cooldown).toBeGreaterThan(840000)
    expect(cooldown).toBeLessThanOrEqual(900000)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("benches a routed target after repeated non-retryable timeout failures", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-timeout",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "timeout-model", provider: "timeout-provider", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("timeout-route"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ cooldownMs: 30_000, firstTokenTimeoutMs: false }),
        fallback: () => Effect.succeed(primary),
      },
    })
    const attempt = () =>
      steps.attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })

    const fail = () =>
      TestLLM.failAfter(
        new AIError({ reason: new AIError.Timeout({ message: "request deadline elapsed", timeoutMs: 1_000 }) }),
      )
    yield* llm.push(fail())
    yield* attempt().pipe(Effect.exit)
    const first = ModelRoute.cooldownUntil(primary.ref)
    expect(first).toBeGreaterThan(Date.now())

    yield* llm.push(fail())
    yield* attempt().pipe(Effect.exit)
    expect(ModelRoute.cooldownUntil(primary.ref) - first).toBeGreaterThan(25_000)
    ModelRoute.resetHealth()
  }),
)

it.effect("benches a routed target after repeated non-retryable 402 billing failures", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-billing",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "billing-model", provider: "billing-provider", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("billing-route"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ cooldownMs: 30_000, firstTokenTimeoutMs: false }),
        fallback: () => Effect.succeed(primary),
      },
    })
    const attempt = () =>
      steps.attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })

    const fail = () =>
      TestLLM.failAfter(
        new AIError({ reason: new AIError.Provider({ problem: "unknown", message: "Payment Required (HTTP 402)" }) }),
      )
    yield* llm.push(fail())
    yield* attempt().pipe(Effect.exit)
    const first = ModelRoute.cooldownUntil(primary.ref)
    expect(first).toBeGreaterThan(Date.now())

    yield* llm.push(fail())
    yield* attempt().pipe(Effect.exit)
    expect(ModelRoute.cooldownUntil(primary.ref) - first).toBeGreaterThan(25_000)
    ModelRoute.resetHealth()
  }),
)

it.effect("fails over to the next target when the retry hook declines a route failure", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(TestLLM.failAfter(new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) })))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        // The hook declines another request to the SAME target; that must not veto the route
        // moving on to an eligible candidate (#1014).
        retry: () => Effect.succeed({ retry: false as const }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("switches to the next credential again on a second quota failure in the same message", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const otherTarget = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let routeFallbackCalls = 0
    const credentialModel = (credentialID: string, next?: ReturnType<typeof SessionRunnerModel.resolved>) =>
      SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("smart-slow"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          credentialID: Credential.ID.make(credentialID),
          ...(next ? { credentialFallback: () => Effect.succeed(next) } : {}),
          fallback: () => {
            routeFallbackCalls++
            return Effect.succeed(otherTarget)
          },
        },
      })
    const modelC = credentialModel("cred-c")
    const modelB = credentialModel("cred-b", modelC)
    const modelA = credentialModel("cred-a", modelB)
    const attempt = (model: ReturnType<typeof SessionRunnerModel.resolved>) =>
      steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)

    yield* llm.push(TestLLM.failAfter(new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) })))
    const first = yield* attempt(modelA)
    expect(Exit.isSuccess(first)).toBe(true)
    if (Exit.isSuccess(first))
      expect(first.value).toEqual(SessionStep.Outcome.Failover({ model: modelB, error: expect.anything() }))

    // A second quota failure on the switched credential, in the same assistant message, tries
    // the next credential on the same provider before any different target (proximity order:
    // credential -> leaf -> sibling plan -> next route, #1014).
    yield* llm.push(TestLLM.failAfter(new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) })))
    const second = yield* attempt(modelB)
    expect(Exit.isSuccess(second)).toBe(true)
    if (Exit.isSuccess(second))
      expect(second.value).toEqual(SessionStep.Outcome.Failover({ model: modelC, error: expect.anything() }))
    expect(routeFallbackCalls).toBe(0)
    expect(yield* llm.requests()).toHaveLength(2)
  }),
)

it.effect("does not fail over within the same message when a quota failure follows partial output", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(
        new AIError({ reason: new AIError.QuotaExceeded({ message: "out of quota" }) }),
        StreamEvent.textStart({ id: "answer" }),
        StreamEvent.textDelta({ id: "answer", text: "partial" }),
      ),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    // Pinned gate (#1014): partial output is already published on this assistant message, so a
    // different model must not append to it via Failover. The cascade continues on a new message
    // instead: Continue when a retry is authorized, and otherwise -- a quota failure is never
    // retried -- ContinueOn with the route's next member (#1806: a session errors only when every
    // candidate is exhausted). The target is still marked failed, so a later re-selection sees it
    // cooling.
    expect(Exit.isSuccess(result) ? result.value._tag : undefined).not.toBe("Failover")
    expect(Exit.isSuccess(result) ? result.value : undefined).toEqual(
      SessionStep.Outcome.ContinueOn({ model: fallback, error: expect.anything() }),
    )
    expect(fallbackCalls).toBe(1)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("cools a rate-limited target for exactly what the provider asked", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(new AIError({ reason: new AIError.RateLimit({ message: "slow down", retryAfterMs: 5_000 }) })),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    const cooldown = ModelRoute.cooldownUntil(primary.ref) - Date.now()
    expect(cooldown).toBeGreaterThan(3000)
    expect(cooldown).toBeLessThanOrEqual(5000)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("holds a rate-limited target until the window the provider reported resets", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(
        new AIError({
          reason: new AIError.RateLimit({
            message: "slow down",
            rateLimit: new HttpRateLimitDetails({
              limit: { requests: "60" },
              remaining: { requests: "0" },
              reset: { requests: "90s" },
            }),
          }),
        }),
      ),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    // The default cooldown is a minute; the provider said the window resets in 90 seconds.
    const held = ModelRoute.limitedUntil(primary.ref) - Date.now()
    expect(held).toBeGreaterThan(80_000)
    expect(held).toBeLessThanOrEqual(90_000)
    expect(ModelRoute.rateLimitOf(primary.ref)?.remaining).toEqual({ requests: "0" })
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("retries the same target before failing over when a route allows more attempts", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 2,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    for (let index = 0; index < 2; index++)
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({ reason: new AIError.Provider({ problem: "internal", message: "primary unavailable" }) }),
        ),
      )

    const run = () =>
      steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)

    const first = yield* run()
    expect(Exit.isSuccess(first)).toBe(true)
    if (Exit.isSuccess(first)) expect(first.value._tag).toBe("Retry")
    expect(fallbackCalls).toBe(0)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(false)

    const result = yield* run()
    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    expect(yield* llm.requests()).toHaveLength(2)
  }),
)

it.live("fails over when a routed provider misses the first-output deadline", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-timeout",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "slow-primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "fast-backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("cheap-fast"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: 10 }),
        fallback: () => Effect.succeed(fallback),
      },
    })
    yield* llm.push(TestLLM.hangAfter())

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Quick check" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Failover")
    expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    // The failover completes on the deadline, not on the provider stream: wait for the
    // request to actually be recorded before snapshotting llm.requests() (issue #488).
    yield* llm.wait(1)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

// The first-output wait only moves a request to another target. Oracle: the rule stated on
// Config.ModelRoute.Health.lastTargetTimeoutMs — with another target to take the request, the
// attempt ends at firstTokenTimeoutMs; with none, the target keeps going until lastTargetTimeoutMs
// (never shorter than the first-output wait), and output that arrives in the meantime stands.
const lastTargetAttempt = (input: {
  readonly slug: string
  readonly policy: ModelRoute.Policy
  readonly response: Stream.Stream<StreamEvent, AIError>
  /** What the route's fallback resolves: another target, or none. */
  readonly next: "target" | "none"
  /** How long resolving the fallback takes, to land output inside it. */
  readonly fallbackDelayMs?: number
}) =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: input.slug,
        directory: "/project",
        version: "test",
      })
      .run()
    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "slow-last", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const other = SessionRunnerModel.resolved(
      languageModel({ id: "other", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("last-target"),
        target: primary.ref,
        attempts: 1,
        policy: input.policy,
        fallback: () => {
          fallbackCalls++
          const next = input.next === "target" ? other : undefined
          return Effect.sleep(input.fallbackDelayMs ?? 0).pipe(Effect.as(next))
        },
      },
    })
    yield* llm.push(input.response)
    const errors: string[] = []
    const started = performance.now()
    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Take your time" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (cause) => {
          errors.push(cause.message)
          return Effect.succeed({ retry: false })
        },
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)
    const elapsedMs = performance.now() - started
    yield* llm.wait(1)
    return { result, elapsedMs, fallbackCalls, errors, requests: (yield* llm.requests()).length }
  })

/** A response that stays silent for `ms`, then answers. */
const answerAfter = (ms: number) =>
  Stream.unwrap(Effect.sleep(ms).pipe(Effect.as(Stream.fromIterable(TestLLM.text("slow but valid", "late")))))

it.live("the last target that can take a request keeps going past the first-output wait and answers", () =>
  Effect.gen(function* () {
    const run = yield* lastTargetAttempt({
      slug: "last-target-answers",
      policy: ModelRoute.policy({ firstTokenTimeoutMs: 20 }),
      response: answerAfter(150),
      next: "none",
    })
    expect(Exit.isSuccess(run.result)).toBe(true)
    if (Exit.isSuccess(run.result)) expect(run.result.value._tag).toBe("Completed")
    expect(run.elapsedMs).toBeGreaterThanOrEqual(140)
    // One request: the slow one was waited for, not restarted.
    expect(run.requests).toBe(1)
    expect(run.errors).toEqual([])
  }),
)

it.live("a target with another to move to still ends at the first-output wait", () =>
  Effect.gen(function* () {
    const run = yield* lastTargetAttempt({
      slug: "last-target-moves-on",
      policy: ModelRoute.policy({ firstTokenTimeoutMs: 20 }),
      response: answerAfter(150),
      next: "target",
    })
    expect(Exit.isSuccess(run.result)).toBe(true)
    if (Exit.isSuccess(run.result)) expect(run.result.value._tag).toBe("Failover")
    expect(run.elapsedMs).toBeLessThan(140)
  }),
)

it.live("the last target still ends at its own limit, never without one", () =>
  Effect.gen(function* () {
    const run = yield* lastTargetAttempt({
      slug: "last-target-limit",
      policy: ModelRoute.policy({ firstTokenTimeoutMs: 20, lastTargetTimeoutMs: 90 }),
      response: TestLLM.hangAfter(),
      next: "none",
    })
    expect(Exit.isSuccess(run.result) && run.result.value._tag === "Completed").toBe(false)
    expect(run.errors).toEqual(["No response output within 90ms"])
    expect(run.elapsedMs).toBeGreaterThanOrEqual(85)
    // Asked once at the wait (nowhere to move), once more by the failover check after the end.
    expect(run.fallbackCalls).toBe(2)
  }),
)

it.live("a last-target limit at or below the first-output wait ends the attempt at the wait, as before", () =>
  Effect.gen(function* () {
    const run = yield* lastTargetAttempt({
      slug: "last-target-off",
      policy: ModelRoute.policy({ firstTokenTimeoutMs: 20, lastTargetTimeoutMs: 20 }),
      response: answerAfter(150),
      next: "none",
    })
    expect(run.errors).toEqual(["No response output within 20ms"])
    expect(run.elapsedMs).toBeLessThan(140)
    // Nothing is asked at the wait: the one lookup is the failover check after the attempt ended.
    expect(run.fallbackCalls).toBe(1)
  }),
)

it.live("output that arrives while the next target is being looked up keeps the attempt", () =>
  Effect.gen(function* () {
    const run = yield* lastTargetAttempt({
      slug: "last-target-race",
      policy: ModelRoute.policy({ firstTokenTimeoutMs: 20 }),
      response: answerAfter(60),
      next: "target",
      fallbackDelayMs: 120,
    })
    expect(Exit.isSuccess(run.result)).toBe(true)
    if (Exit.isSuccess(run.result)) expect(run.result.value._tag).toBe("Completed")
    expect(run.requests).toBe(1)
  }),
)

it.effect("records the failed attempt that fails over, with the exact error", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    ModelRoute.resetHealth()
    const logged: ModelRouteLog.Event[] = []
    ModelRouteLog.setSink((event) => void logged.push(event))
    yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(
        new AIError({ reason: new AIError.Provider({ problem: "internal", message: "primary unavailable" }) }),
      ),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    const attempts = logged.flatMap((event) => (event.kind === "attempt" ? [event.row] : []))
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      route_id: "smart-slow",
      provider_id: "openai",
      model_id: "primary",
      outcome: "failure",
      error_tag: "ProviderInternal",
      error_message: "primary unavailable",
      retryable: true,
      output_started: false,
    })
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("records every failed attempt, including the ones that are retried", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const logged: ModelRouteLog.Event[] = []
    ModelRouteLog.setSink((event) => void logged.push(event))
    yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 2,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    for (let index = 0; index < 2; index++)
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({ reason: new AIError.Provider({ problem: "internal", message: "primary unavailable" }) }),
        ),
      )

    const run = () =>
      steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)

    const first = yield* run()
    expect(Exit.isSuccess(first)).toBe(true)
    if (Exit.isSuccess(first)) expect(first.value._tag).toBe("Retry")
    expect(fallbackCalls).toBe(0)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(false)

    const result = yield* run()
    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    expect(yield* llm.requests()).toHaveLength(2)
    const attempts = logged.flatMap((event) => (event.kind === "attempt" ? [event.row] : []))
    expect(attempts.map((row) => row.outcome)).toEqual(["failure", "failure"])
    expect(attempts.every((row) => row.error_message === "primary unavailable")).toBe(true)
  }),
)

it.effect("a granted retry after routed output has started moves to the next member (#2681)", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-partial",
        directory: "/project",
        version: "test",
      })
      .run()

    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary-partial", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup-partial", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-slow"),
        target: primary.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(
        new AIError({ reason: new AIError.Provider({ problem: "internal", message: "failed after partial output" }) }),
        StreamEvent.textStart({ id: "answer" }),
        StreamEvent.textDelta({ id: "answer", text: "partial" }),
      ),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    // The granted retry is spent on the next member of the fallback chain, never on
    // re-asking the member that just failed: blind re-selection dealt the failed member
    // again in the recovery-three run (#2681). The step-level gate itself stays closed --
    // the continuation is a fresh assistant message, not output appended to this one.
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.ContinueOn({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("a rate limit moves the turn to the next target without retrying the same one", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()
    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-continuity"),
        target: primary.ref,
        attempts: 2,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(fallback)
        },
      },
    })
    yield* llm.push(
      TestLLM.failAfter(new AIError({ reason: new AIError.RateLimit({ message: "slow down", retryAfterMs: 30_000 }) })),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result))
      expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
    expect(fallbackCalls).toBe(1)
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.effect("a target that has already given up twice recently is not retried", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()
    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const policy = ModelRoute.policy({ firstTokenTimeoutMs: false, cooldownMs: 1 })
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    // Two recent give-ups make the primary unsteady: a third transient miss should move the turn, not retry.
    ModelRoute.failed(primary.ref, policy)
    ModelRoute.failed(primary.ref, policy)
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-unsteady"),
        target: primary.ref,
        attempts: 2,
        policy,
        fallback: () => Effect.succeed(fallback),
      },
    })
    yield* llm.push(
      TestLLM.failAfter(new AIError({ reason: new AIError.Provider({ problem: "internal", message: "blip" }) })),
    )

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Failover")
    expect(yield* llm.requests()).toHaveLength(1)
  }),
)

it.live("a session that failed over hedges back to its origin, not the next fallback", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()
    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const origin = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const current = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const other = SessionRunnerModel.resolved(
      languageModel({ id: "third", provider: "google", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    // The session failed over from the origin a moment ago and is now answered by the backup.
    ModelRoute.moved("smart-home", sessionID, origin.ref)
    let fallbackCalls = 0
    const model = SessionRunnerModel.resolved(current.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-home"),
        target: current.ref,
        attempts: 1,
        policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
        hedgeAfterMs: 60,
        origin: () => Effect.succeed(origin),
        fallback: () => {
          fallbackCalls++
          return Effect.succeed(other)
        },
      },
    })
    yield* llm.push(TestLLM.hangAfter())
    yield* llm.push(TestLLM.text("back home", "t1"))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        estimatedInputTokens: 1,
        prepareFor: (next) =>
          Effect.succeed({
            retry: () => Effect.void,
            request: ai.request({ model: next.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Completed")
    const requests = yield* llm.requests()
    expect(requests).toHaveLength(2)
    expect(String(requests[1].model.id)).toBe("primary")
    expect(fallbackCalls).toBe(0)
    expect(ModelRoute.continuityOf("smart-home", sessionID)).toMatchObject({ current: "openai/primary" })
  }),
)

describe("escalation follows the route's autonomy", () => {
  for (const autonomy of [undefined, ...ModelRouteAutonomy.LEVELS]) {
    const races = ModelRouteAutonomy.races(autonomy)
    it.live(
      `a route at ${autonomy ?? "no level"} ${races ? "races" : "does not race"} its next target after two give-ups`,
      () =>
        Effect.gen(function* () {
          ModelRoute.resetHealth()
          const db = (yield* Database.Service).db
          const llm = yield* TestLLM.Test
          const logged: ModelRouteLog.Event[] = []
          ModelRouteLog.setSink((event) => void logged.push(event))
          yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
          const sessionID = Session.ID.create()
          const steps = yield* SessionStep.make.pipe(
            Effect.provide(
              Layer.mock(Snapshot.Service)({
                capture: () => Effect.succeed(undefined),
                files: () => Effect.succeed([]),
              }),
            ),
          )
          yield* db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
            .run()
          yield* db
            .insert(SessionTable)
            .values({
              id: sessionID,
              project_id: Project.ID.global,
              slug: `route-level-${autonomy ?? "unset"}`,
              directory: "/project",
              version: "test",
            })
            .run()
          const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
          const cost = [
            {
              input: Money.USDPerMillionTokens.make(1),
              output: Money.USDPerMillionTokens.make(2),
              cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
            },
          ]
          const limit = { context: 100_000, output: 1_000 }
          const primary = SessionRunnerModel.resolved(
            languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
            { capabilities, cost, limit },
          )
          const fallback = SessionRunnerModel.resolved(
            languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
            { capabilities, cost, limit },
          )
          // A first-output deadline makes the silent primary give up, so failover and the race both show.
          const policy = ModelRoute.policy({ firstTokenTimeoutMs: 50 })
          ModelRoute.failed(primary.ref, policy)
          ModelRoute.failed(primary.ref, policy)
          const model = SessionRunnerModel.resolved(primary.model, {
            capabilities,
            cost,
            limit,
            routing: {
              routeID: Model.ID.make("leveled"),
              target: primary.ref,
              attempts: 1,
              policy,
              autonomy,
              fallback: () => Effect.succeed(fallback),
            },
          })
          yield* llm.push(TestLLM.hangAfter())
          yield* llm.push(TestLLM.text("from the fallback", "t1"))

          const result = yield* steps
            .attempt({
              isLocationClosed: () => false,
              sessionID,
              assistantMessageID: SessionMessage.ID.create(),
              agent: Agent.defaultID,
              model,
              prepared: {
                retry: () => Effect.void,
                request: ai.request({ model: model.model, prompt: "Check the service" }),
                options: {},
                executeTool: () => Effect.die("not used"),
              },
              retry: (_cause, _error, retry) =>
                Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
              estimatedInputTokens: 1,
              prepareFor: (next) =>
                Effect.succeed({
                  retry: () => Effect.void,
                  request: ai.request({ model: next.model, prompt: "Check the service" }),
                  options: {},
                  executeTool: () => Effect.die("not used"),
                }),
              recoverContinuation: true,
              recoverOverflow: Effect.succeed(false),
              recoverSignature: Effect.succeed(false),
            })
            .pipe(Effect.exit)

          // A racing route answers from the next target at once; one that only fails over hands the turn back.
          expect(Exit.isSuccess(result) ? result.value._tag : undefined).toBe(races ? "Completed" : "Failover")
          // The non-racing branch ends on the first-output deadline, which does not wait
          // for the provider stream fiber that records the request (issue #488 audit).
          yield* llm.wait(races ? 2 : 1)
          expect(yield* llm.requests()).toHaveLength(races ? 2 : 1)
          const starts = logged.filter((event) => event.kind === "decision" && event.row.reason === "hedge-started")
          expect(starts).toHaveLength(races ? 1 : 0)
        }),
    )
  }
})

it.live("an escalated route races its next target at once, without a configured hedge delay", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()
    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const policy = ModelRoute.policy({ firstTokenTimeoutMs: false })
    ModelRoute.failed(primary.ref, policy)
    ModelRoute.failed(primary.ref, policy)
    const model = SessionRunnerModel.resolved(primary.model, {
      capabilities,
      cost,
      limit,
      routing: {
        routeID: Model.ID.make("smart-escalate"),
        target: primary.ref,
        attempts: 1,
        policy,
        // No hedgeAfterMs: only the escalation can start the second request.
        fallback: () => Effect.succeed(fallback),
      },
    })
    yield* llm.push(TestLLM.hangAfter())
    yield* llm.push(TestLLM.text("from the escalation", "t1"))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        estimatedInputTokens: 1,
        prepareFor: (next) =>
          Effect.succeed({
            retry: () => Effect.void,
            request: ai.request({ model: next.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Completed")
    const requests = yield* llm.requests()
    expect(requests).toHaveLength(2)
    expect(String(requests[1].model.id)).toBe("backup")
  }),
)

it.live("a capped primary races its next target at once on an escalated route, without a configured hedge delay", () =>
  Effect.gen(function* () {
    ModelRoute.resetHealth()
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const offMembershipLimits = ModelRoute.onMembershipLimits(
      () => ({ concurrent: 10, requestsPerMinute: 100 }),
      "/project",
    )
    yield* Effect.addFinalizer(() => Effect.sync(offMembershipLimits))
    const sessionID = Session.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "route-step",
        directory: "/project",
        version: "test",
      })
      .run()
    const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
    const cost = [
      {
        input: Money.USDPerMillionTokens.make(1),
        output: Money.USDPerMillionTokens.make(2),
        cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
      },
    ]
    const limit = { context: 100_000, output: 1_000 }
    const primary = SessionRunnerModel.resolved(
      languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const fallback = SessionRunnerModel.resolved(
      languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
      { capabilities, cost, limit },
    )
    const policy = ModelRoute.policy({ firstTokenTimeoutMs: false })
    ModelRoute.failed(primary.ref, policy)
    ModelRoute.failed(primary.ref, policy)
    const model = {
      ...SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("smart-escalate-capped"),
          target: primary.ref,
          attempts: 1,
          policy,
          // No hedgeAfterMs: only the escalation can start the second request.
          fallback: () => Effect.succeed(fallback),
        },
      }),
      membership: { providerID: "openai" },
    }
    yield* llm.push(TestLLM.hangAfter())
    yield* llm.push(TestLLM.text("from the escalation", "t1"))

    const result = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Check the service" }),
          options: {},
          executeTool: () => Effect.die("not used"),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        estimatedInputTokens: 1,
        prepareFor: (next) =>
          Effect.succeed({
            retry: () => Effect.void,
            request: ai.request({ model: next.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)

    expect(Exit.isSuccess(result)).toBe(true)
    if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Completed")
    const requests = yield* llm.requests()
    expect(requests).toHaveLength(2)
    expect(String(requests[1].model.id)).toBe("backup")
    expect(ModelRoute.membershipSnapshot("openai").inFlight).toBe(0)
  }),
)

describe("the route log and pool health time the model's response, not the step after it", () => {
  // Real time, because the step reads performance.now(): TestClock cannot make a tool run long or a stream
  // slow. WAIT_MS is how long the tool, the pause in the stream or the compaction takes. A slow stream must
  // be slow by both thresholds, so they sit below WAIT_MS. Nothing asserts how fast a fast reply is: those
  // tests compare the response with the step's own span, so a loaded runner cannot fail them.
  const WAIT_MS = 300
  const MAX_RESPONSE_MS = 200
  const OUTPUT_TOKENS = 1_000
  // 1,000 output tokens over 300ms or more is at most 3,333 tokens per second.
  const MIN_TOKENS_PER_SECOND = 5_000
  // `slow` is what pool health makes of the attempt the route log recorded, by that one threshold.
  const thresholds = [
    {
      name: "maxResponseTimeMs",
      health: { maxResponseTimeMs: MAX_RESPONSE_MS },
      slow: (attempt: ModelRouteLog.Attempt) => (attempt.response_ms ?? Number.NaN) > MAX_RESPONSE_MS,
    },
    {
      name: "minOutputTokensPerSecond",
      health: { minOutputTokensPerSecond: MIN_TOKENS_PER_SECOND },
      slow: (attempt: ModelRouteLog.Attempt) => (attempt.tokens_per_second ?? Number.NaN) < MIN_TOKENS_PER_SECOND,
    },
  ] as const

  /** Runs one routed step whose first slow sample cools its target, and returns the attempt it recorded. */
  const timedStep = (input: {
    readonly health: { readonly maxResponseTimeMs?: number; readonly minOutputTokensPerSecond?: number }
    readonly response: TestLLM.Response
    /** What the step's tool call does before it returns. */
    readonly tool?: Effect.Effect<void>
    readonly recoverOverflow?: Effect.Effect<boolean>
  }) =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const logged: ModelRouteLog.Event[] = []
      ModelRouteLog.setSink((event) => void logged.push(event))
      yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
      const sessionID = Session.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "route-timing",
          directory: "/project",
          version: "test",
        })
        .run()
      const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
      const cost = [
        {
          input: Money.USDPerMillionTokens.make(1),
          output: Money.USDPerMillionTokens.make(2),
          cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
        },
      ]
      const limit = { context: 100_000, output: 1_000 }
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("timed"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false, sampleWindow: 1, slowThreshold: 1, ...input.health }),
          fallback: () => Effect.succeed(undefined),
        },
      })
      yield* llm.push(input.response)

      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID: SessionMessage.ID.create(),
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Build the project" }),
            options: {},
            executeTool: () =>
              (input.tool ?? Effect.die("not used")).pipe(
                Effect.as({ content: [{ type: "text" as const, text: "Build finished" }] }),
              ),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: input.recoverOverflow ?? Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      const attempts = logged.flatMap((event) => (event.kind === "attempt" ? [event.row] : []))
      expect(attempts).toHaveLength(1)
      return { result, attempt: attempts[0], target: primary.ref }
    })

  for (const threshold of thresholds) {
    it.live(`a long tool run after a fast reply does not count against the model by ${threshold.name}`, () =>
      Effect.gen(function* () {
        const step = yield* timedStep({
          health: threshold.health,
          response: TestLLM.complete(
            { reason: "tool-calls", usage: { outputTokens: OUTPUT_TOKENS } },
            StreamEvent.toolCall({ id: "call-build", name: "build", input: {} }),
          ),
          tool: Effect.sleep(WAIT_MS),
        })
        const response = step.attempt.response_ms ?? Number.NaN

        expect(Exit.isSuccess(step.result) ? step.result.value._tag : undefined).toBe("Completed")
        // The step's span still holds the tool run, and the response time ends before most of it. Half the
        // wait leaves room for the part of the tool run that overlaps the end of the stream.
        expect(step.attempt.time_ended - step.attempt.time_started - response).toBeGreaterThanOrEqual(WAIT_MS / 2)
        // Speed is measured over the response, so its output time fits inside the response time.
        expect((OUTPUT_TOKENS * 1_000) / (step.attempt.tokens_per_second ?? Number.NaN)).toBeLessThanOrEqual(
          response + 1,
        )
        // Pool health judged the same measurement the route log recorded.
        expect(ModelRoute.coolingDown(step.target)).toBe(threshold.slow(step.attempt))
      }),
    )

    it.live(`a slow stream is slow by ${threshold.name}`, () =>
      Effect.gen(function* () {
        const reason = "stop" as const
        const step = yield* timedStep({
          health: threshold.health,
          response: Stream.fromIterable([
            StreamEvent.stepStart({ index: 0 }),
            StreamEvent.textStart({ id: "t1" }),
            StreamEvent.textDelta({ id: "t1", text: "A slow" }),
          ]).pipe(
            Stream.concat(Stream.fromEffect(Effect.sleep(WAIT_MS)).pipe(Stream.drain)),
            Stream.concat(
              Stream.fromIterable([
                StreamEvent.textDelta({ id: "t1", text: " answer" }),
                StreamEvent.textEnd({ id: "t1" }),
                StreamEvent.stepFinish({ index: 0, reason, usage: { outputTokens: OUTPUT_TOKENS } }),
                StreamEvent.finish({ reason }),
              ]),
            ),
          ),
        })

        expect(Exit.isSuccess(step.result) ? step.result.value._tag : undefined).toBe("Completed")
        expect(ModelRoute.coolingDown(step.target)).toBe(true)
        expect(step.attempt.response_ms).toBeGreaterThanOrEqual(WAIT_MS - 5)
        expect(step.attempt.tokens_per_second).toBeLessThan(MIN_TOKENS_PER_SECOND)
      }),
    )
  }

  it.live("an overflow attempt's response time leaves out the compaction it triggers", () =>
    Effect.gen(function* () {
      const step = yield* timedStep({
        health: thresholds[0].health,
        response: TestLLM.failAfter(new AIError({ reason: new AIError.ContextOverflow({ message: "Too long" }) })),
        recoverOverflow: Effect.sleep(WAIT_MS).pipe(Effect.as(true)),
      })

      expect(Exit.isSuccess(step.result) ? step.result.value._tag : undefined).toBe("Compacted")
      expect(step.attempt).toMatchObject({ outcome: "failure", error_tag: "ContextOverflow" })
      // The compaction starts after the stream has ended, so all of it lies between the two ends.
      expect(
        step.attempt.time_ended - step.attempt.time_started - (step.attempt.response_ms ?? Number.NaN),
      ).toBeGreaterThanOrEqual(WAIT_MS / 2)
    }),
  )
})

// #1806: the failover gate must admit every failure class that indicts the target, not
// only retryable/auth/quota ones — a session moves to the next candidate on ANY
// candidate error and errors only when every candidate is exhausted (Drew, 2026-11-06).
describe("SessionStep failover classes (#1806)", () => {
  const attemptWith = (error: AIError, serveFallback: boolean) =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "failover-classes",
          directory: "/project",
          version: "test",
        })
        .run()
      const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
      const cost = [
        {
          input: Money.USDPerMillionTokens.make(1),
          output: Money.USDPerMillionTokens.make(2),
          cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
        },
      ]
      const limit = { context: 100_000, output: 1_000 }
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      const fallback = SessionRunnerModel.resolved(
        languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      let fallbackCalls = 0
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("failover-classes"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => {
            fallbackCalls++
            return Effect.succeed(serveFallback ? fallback : undefined)
          },
        },
      })
      yield* llm.push(TestLLM.failAfter(error))
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      return { result, fallbackCalls, fallback }
    })

  it.effect("fails over on an authentication failure (the not-signed-in class)", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback } = yield* attemptWith(
        new AIError({
          reason: new AIError.Authentication({ message: "Claude Code is not signed in on this machine" }),
        }),
        true,
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
    }),
  )

  it.effect("fails over on a quota-exhausted failure", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback } = yield* attemptWith(
        new AIError({ reason: new AIError.QuotaExceeded({ message: "Individual quota reached" }) }),
        true,
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
    }),
  )

  it.effect("fails over on an unclassified InvalidRequest (a model the provider no longer serves)", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback } = yield* attemptWith(
        new AIError({ reason: new AIError.InvalidRequest({ message: "model not found" }) }),
        true,
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
    }),
  )

  it.effect("fails over on a target-side timeout", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback } = yield* attemptWith(
        new AIError({ reason: new AIError.Timeout({ message: "provider timed out" }) }),
        true,
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
    }),
  )

  it.effect("fails over on an UnsupportedOperation (the target does not support the operation)", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback } = yield* attemptWith(
        new AIError({
          reason: new AIError.Unsupported({
            message: "operation not supported by this route",
            operation: "request",
          }),
        }),
        true,
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
    }),
  )

  it.effect("does not fail over a payload-too-large InvalidRequest — size recovery owns the request", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls } = yield* attemptWith(
        new AIError({
          reason: new AIError.PayloadTooLarge({ message: "request entity too large" }),
        }),
        true,
      )
      expect(fallbackCalls).toBe(0)
      if (Exit.isSuccess(result)) expect(result.value._tag).not.toBe("Failover")
    }),
  )

  it.effect("does not fail over a context-overflow InvalidRequest — size recovery owns the request", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls } = yield* attemptWith(
        new AIError({
          reason: new AIError.ContextOverflow({ message: "context length exceeded" }),
        }),
        true,
      )
      expect(fallbackCalls).toBe(0)
      if (Exit.isSuccess(result)) expect(result.value._tag).not.toBe("Failover")
    }),
  )

  it.effect("errors once with the candidate's failure when every candidate is exhausted", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls } = yield* attemptWith(
        new AIError({ reason: new AIError.InvalidRequest({ message: "model not found" }) }),
        false,
      )
      expect(fallbackCalls).toBe(1)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(JSON.stringify(result.cause)).toContain("model not found")
    }),
  )
})

// code#9549: a dead or walled leg must end on its first failure — the target is
// benched (the shared record other selections read) and the turn fails over in
// the same turn — even when the retry hook grants a retry and the route's
// per-target attempt budget would otherwise allow more tries. Before the fix,
// a granted retry re-issued the request on the same target: sessions burned
// 1,000+ calls on a provider that had already answered "account disabled".
describe("SessionStep dead and walled legs (code#9549)", () => {
  const attemptWith = (error: AIError) =>
    Effect.gen(function* () {
      ModelRoute.resetHealth()
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const logged: ModelRouteLog.Event[] = []
      ModelRouteLog.setSink((event) => void logged.push(event))
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "dead-leg",
          directory: "/project",
          version: "test",
        })
        .run()
      const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
      const cost = [
        {
          input: Money.USDPerMillionTokens.make(1),
          output: Money.USDPerMillionTokens.make(2),
          cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
        },
      ]
      const limit = { context: 100_000, output: 1_000 }
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      const fallback = SessionRunnerModel.resolved(
        languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      let fallbackCalls = 0
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("dead-leg"),
          target: primary.ref,
          // Three requests per target: without the dead-leg guard, a granted
          // retry would spend them all on the dead target.
          attempts: 3,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => {
            fallbackCalls++
            return Effect.succeed(fallback)
          },
        },
      })
      yield* llm.push(TestLLM.failAfter(error))
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Check the service" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          // The hook grants every retry it is offered: the step must still
          // refuse to re-issue on a dead or walled target.
          retry: () => Effect.succeed({ retry: true, attempt: 1, delay: 0 }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      const attempts = logged.flatMap((event) => (event.kind === "attempt" ? [event.row] : []))
      ModelRouteLog.setSink(undefined)
      return { result, fallbackCalls, fallback, primary, attempts, requests: yield* llm.requests() }
    })

  it.effect("fails over on the first account-disabled refusal and benches the target", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback, primary, attempts, requests } = yield* attemptWith(
        new AIError({
          reason: new AIError.Authentication({
            message:
              "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
          }),
        }),
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
      // Exactly one call was spent on the dead leg, and its attempt row names
      // the failover destination.
      expect(requests).toHaveLength(1)
      expect(attempts).toHaveLength(1)
      expect(attempts[0]).toMatchObject({ outcome: "failure", failed_over_to: "anthropic/backup" })
      // The bench is the shared dead-leg record: later selections skip it.
      expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    }),
  )

  it.effect("fails over on the first quota exhaustion stated in the provider's words", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, fallback, primary, requests } = yield* attemptWith(
        new AIError({
          reason: new AIError.Provider({
            problem: "unknown",
            message: "Individual quota reached. Please upgrade your subscription to increase your limits.",
          }),
        }),
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
      expect(requests).toHaveLength(1)
      expect(ModelRoute.coolingDown(primary.ref)).toBe(true)
    }),
  )

  it.effect("still retries a transient failure on the same target within its attempt budget", () =>
    Effect.gen(function* () {
      const { result, fallbackCalls, requests } = yield* attemptWith(
        new AIError({ reason: new AIError.Provider({ problem: "internal", message: "primary unavailable" }) }),
      )
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result)) expect(result.value._tag).toBe("Retry")
      expect(fallbackCalls).toBe(0)
      expect(requests).toHaveLength(1)
    }),
  )
})

// #1903: a provider that keeps completing with a few tokens and no message
// (no text, no reasoning, no tool call) recorded every attempt as a success
// and looped the session forever. Three in a row now count as a failed
// attempt: the row says so, the target is benched, and the turn fails over
// or ends with a visible error. A productive completion resets the streak.
describe("empty-completion streak (#1903)", () => {
  const capabilities = { tools: true, input: ["text"], output: ["text"] } as const
  const cost = [
    {
      input: Money.USDPerMillionTokens.make(1),
      output: Money.USDPerMillionTokens.make(2),
      cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
    },
  ]
  const limit = { context: 100_000, output: 1_000 }
  const empty = {
    reason: "stop",
    usage: {
      inputTokens: 110_000,
      outputTokens: 4,
      nonCachedInputTokens: 110_000,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningTokens: 0,
    },
  } as const

  const setup = (db: Database.Interface["db"], sessionID: Session.ID, slug: string) =>
    Effect.gen(function* () {
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({ id: sessionID, project_id: Project.ID.global, slug, directory: "/project", version: "test" })
        .run()
    })

  const runAttempt = (
    steps: Effect.Success<typeof SessionStep.make>,
    llm: TestLLM.TestInterface,
    sessionID: Session.ID,
    model: any,
    scripted: any,
  ) =>
    Effect.gen(function* () {
      yield* llm.push(scripted)
      return yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID: SessionMessage.ID.create(),
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Continue the work" }),
            options: {},
            executeTool: () => Effect.die("not used"),
          },
          retry: (_cause: unknown, _error: unknown, retry: boolean) =>
            Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)
    })

  it.effect("fails over on the third consecutive no-message completion and records it as a failure", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      ModelRoute.resetHealth()
      const logged: ModelRouteLog.Event[] = []
      ModelRouteLog.setSink((event) => void logged.push(event))
      yield* Effect.addFinalizer(() => Effect.sync(() => ModelRouteLog.setSink(undefined)))
      const sessionID = Session.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* setup(db, sessionID, "empty-streak")
      const primary = SessionRunnerModel.resolved(
        languageModel({ id: "primary", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      const fallback = SessionRunnerModel.resolved(
        languageModel({ id: "backup", provider: "anthropic", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      let fallbackCalls = 0
      const model = SessionRunnerModel.resolved(primary.model, {
        capabilities,
        cost,
        limit,
        routing: {
          routeID: Model.ID.make("smart-slow"),
          target: primary.ref,
          attempts: 1,
          policy: ModelRoute.policy({ firstTokenTimeoutMs: false }),
          fallback: () => {
            fallbackCalls++
            return Effect.succeed(fallback)
          },
        },
      })

      const first = yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      const second = yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      expect(Exit.isSuccess(first)).toBe(true)
      expect(Exit.isSuccess(second)).toBe(true)
      if (Exit.isSuccess(first)) expect(first.value).toEqual(SessionStep.Outcome.EmptyResponse())
      expect(fallbackCalls).toBe(0)

      const third = yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      expect(Exit.isSuccess(third)).toBe(true)
      if (Exit.isSuccess(third))
        expect(third.value).toEqual(SessionStep.Outcome.Failover({ model: fallback, error: expect.anything() }))
      expect(fallbackCalls).toBe(1)
      expect(ModelRoute.coolingDown(primary.ref)).toBe(true)

      const attempts = logged.flatMap((event) => (event.kind === "attempt" ? [event.row] : []))
      expect(attempts.map((row) => row.outcome)).toEqual(["success", "success", "failure"])
      expect(attempts[2]).toMatchObject({ error_tag: "EmptyCompletion", failed_over_to: "anthropic/backup" })
      expect(yield* llm.requests()).toHaveLength(3)
    }),
  )

  it.effect("ends the turn with a visible error on the third empty completion when there is no route", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const sessionID = Session.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* setup(db, sessionID, "empty-streak-unrouted")
      const model = SessionRunnerModel.resolved(
        languageModel({ id: "solo", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )

      yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      const third = yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      expect(Exit.isFailure(third)).toBe(true)
      if (Exit.isFailure(third)) {
        const error = Cause.squash(third.cause)
        expect(error).toBeInstanceOf(StepFailedError)
        if (error instanceof StepFailedError) expect(error.error.type).toBe("provider.empty-completion")
      }
    }),
  )

  it.effect("a bare stop with no reported usage does not count toward the streak", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const sessionID = Session.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* setup(db, sessionID, "empty-streak-bare-stop")
      const model = SessionRunnerModel.resolved(
        languageModel({ id: "solo", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )

      // TestLLM.stop() is the harness's clean turn ending: a finish with no
      // content and no usage reported. Three in a row across prompts are
      // normal operation, not the #1903 stall (which reported ~4 tokens).
      for (let index = 0; index < 3; index++) {
        const result = yield* runAttempt(steps, llm, sessionID, model, TestLLM.stop())
        expect(Exit.isSuccess(result)).toBe(true)
      }
      expect(SessionStep.emptyCompletionCount(sessionID + "|openai/solo")).toBe(0)
    }),
  )

  it.effect("a productive completion resets the streak", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const sessionID = Session.ID.create()
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* setup(db, sessionID, "empty-streak-reset")
      const model = SessionRunnerModel.resolved(
        languageModel({ id: "solo", provider: "openai", api: ChatCompletions }),
        { capabilities, cost, limit },
      )
      const productive = TestLLM.complete(
        {
          reason: "stop",
          usage: {
            inputTokens: 100,
            outputTokens: 12,
            nonCachedInputTokens: 100,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            reasoningTokens: 0,
          },
        },
        StreamEvent.textStart({ id: "t1" }),
        StreamEvent.textDelta({ id: "t1", text: "working on it" }),
      )

      for (const scripted of [TestLLM.complete(empty), productive, TestLLM.complete(empty), TestLLM.complete(empty)]) {
        const result = yield* runAttempt(steps, llm, sessionID, model, scripted)
        expect(Exit.isSuccess(result)).toBe(true)
      }
      // The reset means the two post-productive empties are only a streak of
      // two; one more trips the limit, proving the count restarted.
      const fifth = yield* runAttempt(steps, llm, sessionID, model, TestLLM.complete(empty))
      expect(Exit.isFailure(fifth)).toBe(true)
    }),
  )
})

it.effect("records the cost the endpoint reports instead of the catalog price", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [
          {
            input: Money.USDPerMillionTokens.make(1),
            output: Money.USDPerMillionTokens.make(2),
            cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
          },
        ],
      },
    )
    yield* llm.push(
      TestLLM.complete({
        reason: "stop",
        usage: { inputTokens: 10, outputTokens: 4, nonCachedInputTokens: 10, cost: { usd: 0, source: "provider" } },
      }),
    )
    yield* steps.attempt({
      isLocationClosed: () => false,
      sessionID,
      assistantMessageID,
      agent: Agent.defaultID,
      model,
      prepared: {
        retry: () => Effect.void,
        request: ai.request({ model: model.model, prompt: "Hello" }),
        options: {},
        executeTool: () => Effect.die("no tools"),
      },
      retry: () => Effect.succeed({ retry: false }),
      recoverContinuation: true,
      recoverOverflow: Effect.succeed(false),
      recoverSignature: Effect.succeed(false),
    })

    const message = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, assistantMessageID))
      .get()
    expect(message?.data).toMatchObject({ finish: "stop", cost: 0 })
    expect(yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()).toMatchObject({ cost: 0 })
  }),
)

// Interrupts an attempt running a tool that stops on `cancel` and one that never does, and returns how the step and
// its calls were recorded.
const stopTwoTools = (how: {
  reason: "user" | "shutdown" | undefined
  locationClosed: boolean
  handoffPrepared?: boolean
  // What the cooperative tool does once asked to stop; by default it fails with its partial output.
  stopped?: Effect.Effect<never, Permission.DeclinedError>
}) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } },
        StreamEvent.toolCall({ id: "call-cooperative", name: "test", input: {} }),
        StreamEvent.toolCall({ id: "call-stuck", name: "test", input: {} }),
      ),
    )
    const stopped: Effect.Effect<never, Permission.DeclinedError | Tool.Error> =
      how.stopped ?? Effect.fail(new Tool.Error({ message: "partial output", metadata: { interrupted: true } }))
    const listening = yield* Deferred.make<void>()
    const stuck = yield* Deferred.make<void>()
    let interrupted = false
    const attempt = yield* steps
      .attempt({
        isLocationClosed: () => how.locationClosed,
        interruption: () => how.reason,
        handoffPrepared: () => how.handoffPrepared === true,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Run two tools" }),
          options: {},
          executeTool: (input) =>
            input.call.id === "call-cooperative"
              ? // Like the shell tool: stops on `cancel` and fails with what it has.
                Deferred.succeed(listening, undefined).pipe(
                  Effect.andThen(input.cancel ?? Effect.never),
                  Effect.andThen(stopped),
                )
              : Deferred.succeed(stuck, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true
                    }),
                  ),
                ),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(listening)
    yield* Deferred.await(stuck)
    yield* Fiber.interrupt(attempt)
    const exit = yield* Fiber.await(attempt)
    const [message] = yield* SessionHistory.withParts(
      db,
      yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    return { exit, data: message?.data, requests: (yield* llm.requests()).length, interrupted }
  })

for (const locationClosed of [false, true])
  it.live(
    `lets a tool the user stopped fail with its own error and interrupts the others at once${locationClosed ? ", after a Location reload" : ""}`,
    () =>
      Effect.gen(function* () {
        const started = Date.now()
        const { exit, data, requests, interrupted } = yield* stopTwoTools({ reason: "user", locationClosed })
        expect(Exit.hasInterrupts(exit)).toBe(true)
        expect(requests).toBe(1)
        expect(interrupted).toBe(true)
        expect(Date.now() - started).toBeLessThan(2_000)
        expect(data).toMatchObject({
          error: { type: "aborted", message: "Step interrupted" },
          content: [
            {
              type: "tool",
              id: "call-cooperative",
              state: {
                status: "error",
                error: { type: "tool.execution", message: "partial output" },
                metadata: { interrupted: true },
              },
            },
            {
              type: "tool",
              id: "call-stuck",
              state: { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } },
            },
          ],
        })
      }),
  )

// The provider stream has completed when the step is stopped, so the stop arrives while the step waits for its tools.
it.live("classifies what a tool raises while the user's stop settles it: a decline", () =>
  Effect.gen(function* () {
    const { exit, data } = yield* stopTwoTools({
      reason: "user",
      locationClosed: false,
      stopped: Effect.fail(new Permission.DeclinedError()),
    })
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(data).toMatchObject({
      error: { type: "aborted", message: "Step interrupted" },
      content: [
        {
          type: "tool",
          id: "call-cooperative",
          state: { status: "error", error: { type: "aborted", message: "The user declined this tool call" } },
        },
        {
          type: "tool",
          id: "call-stuck",
          state: { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } },
        },
      ],
    })
  }),
)

it.live("classifies what a tool raises while the user's stop settles it: a defect", () =>
  Effect.gen(function* () {
    const { exit } = yield* stopTwoTools({ reason: "user", locationClosed: false, stopped: Effect.die("tool broke") })
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
  }),
)

// A permission decline must stop the tools still running beside it, not wait for them to finish on their own.
it.live("stops a running sibling tool when another tool's permission is declined", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } },
        StreamEvent.toolCall({ id: "call-running", name: "test", input: {} }),
        StreamEvent.toolCall({ id: "call-declined", name: "test", input: {} }),
      ),
    )
    const running = yield* Deferred.make<void>()
    let interrupted = false
    const outcome = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Run two tools" }),
          options: {},
          // Like a shell command the user approved: it runs until something stops it.
          executeTool: (input) =>
            input.call.id === "call-running"
              ? Deferred.succeed(running, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true
                    }),
                  ),
                )
              : Deferred.await(running).pipe(Effect.andThen(Effect.fail(new Permission.DeclinedError()))),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit, Effect.timeoutOption("2 seconds"))
    // The decline arrives while the sibling runs, so the step must stop it instead of waiting for it.
    expect(Option.isSome(outcome)).toBe(true)
    expect(interrupted).toBe(true)
    expect(outcome.pipe(Option.match({ onNone: () => false, onSome: Exit.hasInterrupts }))).toBe(true)
    const [message] = yield* SessionHistory.withParts(
      db,
      yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    expect(message?.data).toMatchObject({
      error: { type: "aborted", message: "Step interrupted" },
      content: [
        {
          type: "tool",
          id: "call-running",
          state: { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } },
        },
        {
          type: "tool",
          id: "call-declined",
          state: { status: "error", error: { type: "aborted", message: "The user declined this tool call" } },
        },
      ],
    })
  }),
)

// A tool that ends interrupted on its own is not a step failure while a handoff is saving its work: its siblings keep
// running, so a saved call doesn't take the other calls in its step down with it.
const interruptOneOfTwoTools = (how: { handoff: boolean }) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } },
        StreamEvent.toolCall({ id: "call-exits", name: "test", input: {} }),
        StreamEvent.toolCall({ id: "call-sibling", name: "test", input: {} }),
      ),
    )
    const exit = yield* Deferred.make<void>()
    const siblingStarted = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()
    const attempt = yield* steps
      .attempt({
        isLocationClosed: () => false,
        interruption: () => undefined,
        handoffPrepared: () => how.handoff,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Run two tools" }),
          options: {},
          executeTool: (input) =>
            input.call.id === "call-exits"
              ? Deferred.await(exit).pipe(Effect.andThen(Effect.interrupt))
              : Deferred.succeed(siblingStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ content: [{ type: "text" as const, text: "done" }] }),
                  Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
                ),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(siblingStarted)
    yield* Deferred.succeed(exit, undefined)
    let stoppedWhileWaiting = false
    if (how.handoff) {
      // Nothing should stop the sibling during a handoff, so a moment later it is still waiting.
      yield* Effect.sleep(20)
      stoppedWhileWaiting = yield* Deferred.isDone(stopped)
    } else {
      // The step's failure watch stops the sibling; wait for it, bounded so a regression fails instead of hanging.
      yield* Deferred.await(stopped).pipe(Effect.timeoutOption(Duration.seconds(2)))
    }
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.await(attempt)
    return { stoppedWhileWaiting, stopped: yield* Deferred.isDone(stopped) }
  })

it.live("does not stop a sibling when a call ends interrupted during a Code Mode handoff", () =>
  Effect.gen(function* () {
    const { stoppedWhileWaiting, stopped } = yield* interruptOneOfTwoTools({ handoff: true })
    expect(stoppedWhileWaiting).toBe(false)
    expect(stopped).toBe(false)
  }),
)

// Without that handoff an interrupt-only exit fails the step as it always has, and stops the rest.
it.live("stops a sibling when a call ends interrupted outside a handoff", () =>
  Effect.gen(function* () {
    const { stopped } = yield* interruptOneOfTwoTools({ handoff: false })
    expect(stopped).toBe(true)
  }),
)

// Without a handoff nothing will take the calls over, so they settle here however the step was interrupted.
for (const reason of ["shutdown", undefined] as const)
  it.live(
    `settles every call as interrupted on ${reason === "shutdown" ? "a server shutdown" : "an unexplained interrupt"} without a handoff`,
    () =>
      Effect.gen(function* () {
        const { exit, data, requests, interrupted } = yield* stopTwoTools({ reason, locationClosed: false })
        expect(Exit.hasInterrupts(exit)).toBe(true)
        expect(requests).toBe(1)
        expect(interrupted).toBe(true)
        const generic = { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } }
        expect(data).toMatchObject({
          error: { type: "aborted", message: "Step interrupted" },
          content: [
            { type: "tool", id: "call-cooperative", state: generic },
            { type: "tool", id: "call-stuck", state: generic },
          ],
        })
      }),
  )

const failTools = (locationClosed: boolean, ...errors: SessionModelRequest.ExecuteError[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } },
        ...errors.map((_, index) => StreamEvent.toolCall({ id: String(index), name: "test", input: {} })),
      ),
    )
    const stops: string[] = []
    const ready = yield* Deferred.make<void>()
    const exit = yield* steps
      .attempt({
        isLocationClosed: () => locationClosed,
        interruption: () => undefined,
        stopReason: (reason) => Effect.sync(() => void stops.push(reason)),
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Run a tool" }),
          options: {},
          // Both decisions have been made by the time either tool can interrupt its sibling.
          executeTool: ({ call }) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                const index = Number(call.id)
                yield* index === errors.length - 1 ? Deferred.succeed(ready, undefined) : Deferred.await(ready)
                return yield* Effect.fail(errors[index])
              }),
            ),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
        recoverSignature: Effect.succeed(false),
      })
      .pipe(Effect.exit)
    const [message] = yield* SessionHistory.withParts(
      db,
      yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    return { exit, stops, data: message?.data }
  })

it.live("reports the cause even when its text also appears in the command", () =>
  Effect.gen(function* () {
    const { data } = yield* failTools(
      false,
      new Tool.Error({ message: "Unable to execute command: echo denied", error: new Error("denied") }),
    )
    expect(data).toMatchObject({
      content: [{ type: "tool", state: { status: "error", error: { message: "denied" } } }],
    })
  }),
)

it.live("cuts a failed tool's message to the tool output limits", () =>
  Effect.gen(function* () {
    const lines = Array.from({ length: 2_400 }, (_, index) => `line ${index + 1}`)
    const { data } = yield* failTools(
      false,
      new Tool.Error({ message: "Command failed", error: new Error(lines.join("\n")) }),
    )
    expect(data).toMatchObject({
      content: [
        {
          type: "tool",
          state: {
            status: "error",
            error: {
              message: expect.stringMatching(
                /\nline 1000\n\n\[lines 1001-1400 of 2400 cut \(.+\); full output saved to .+\]\n\nline 1401\n[\s\S]+\nline 2400$/,
              ),
            },
          },
        },
      ],
    })
  }),
)

for (const closed of [false, true]) {
  it.live(`records a permission decline as a user stop (location closed: ${closed})`, () =>
    Effect.gen(function* () {
      const { exit, stops, data } = yield* failTools(closed, new Permission.DeclinedError())
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(stops).toEqual(["user"])
      expect(data).toMatchObject({ content: [{ state: { error: { message: "The user declined this tool call" } } }] })
    }),
  )

  it.live(`continues a cancelled permission only after reload (location closed: ${closed})`, () =>
    Effect.gen(function* () {
      const { exit, stops, data } = yield* failTools(closed, new Permission.CancelledError())
      expect(stops).toEqual([])
      expect(data).toMatchObject({
        content: [{ state: { error: { type: closed ? "tool.interrupted" : "aborted" } } }],
      })
      if (closed) return expect(exit).toMatchObject({ value: { _tag: "Reloaded" } })
      expect(Exit.hasInterrupts(exit)).toBe(true)
    }),
  )

  it.live(`distinguishes question dismissal from reload (location closed: ${closed})`, () =>
    Effect.gen(function* () {
      const { exit, stops, data } = yield* failTools(closed, new QuestionTool.CancelledError())
      expect(stops).toEqual(closed ? [] : ["user"])
      expect(Exit.hasInterrupts(exit)).toBe(!closed)
      const message = closed
        ? "Interaction cancelled because the location shut down"
        : "The user dismissed this question"
      expect(data).toMatchObject({
        content: [{ state: { error: { type: closed ? "tool.interrupted" : "aborted", message } } }],
      })
    }),
  )
}

it.live("a user rejection takes precedence over a sibling cancelled by reload", () =>
  Effect.gen(function* () {
    const { exit, stops, data } = yield* failTools(
      true,
      new Permission.CancelledError(),
      new Permission.DeclinedError(),
    )
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(stops).toEqual(["user"])
    expect(data).toMatchObject({
      content: [
        { state: { error: { type: "aborted", message: expect.stringContaining("location shut down") } } },
        { state: { error: { type: "aborted", message: "The user declined this tool call" } } },
      ],
    })
  }),
)

it.live("leaves an interrupted step as a crash would while the server hands its daemon over", () =>
  Effect.gen(function* () {
    const { exit, data, requests } = yield* stopTwoTools({
      reason: "shutdown",
      locationClosed: false,
      handoffPrepared: true,
    })
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(requests).toBe(1)
    // No step end and no settled call: the next server finds the calls unsettled.
    expect(data).not.toHaveProperty("error")
    expect(data).toMatchObject({
      content: [
        { type: "tool", id: "call-cooperative", state: { status: "running" } },
        { type: "tool", id: "call-stuck", state: { status: "running" } },
      ],
    })
  }),
)

for (const finish of ["stop", "content-filter"] as const) {
  it.effect(
    `persists context-sized tokens and billed cost onto the assistant message when a step settles with ${finish}`,
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const llm = yield* TestLLM.Test
        const sessionID = Session.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(
            Layer.mock(Snapshot.Service)({
              capture: () => Effect.succeed(undefined),
              files: () => Effect.succeed([]),
            }),
          ),
        )
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .run()
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "step",
            directory: "/project",
            version: "test",
          })
          .run()
        const model = SessionRunnerModel.resolved(
          languageModel({
            id: "test-model",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 100_000, output: 1_000 },
            cost: [
              {
                input: Money.USDPerMillionTokens.make(1),
                output: Money.USDPerMillionTokens.make(2),
                cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
              },
            ],
          },
        )
        yield* llm.push(
          TestLLM.complete({
            reason: finish,
            usage: {
              inputTokens: 180_650,
              nonCachedInputTokens: 150,
              cacheReadInputTokens: 180_000,
              cacheWriteInputTokens: 500,
              outputTokens: 220,
              contextTokens: 90_050,
            },
          }),
        )
        const result = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID,
            assistantMessageID,
            agent: Agent.defaultID,
            model,
            prepared: {
              retry: () => Effect.void,
              request: ai.request({ model: model.model, prompt: "hello" }),
              options: {},
              executeTool: () => Effect.succeed({ content: [{ type: "text", text: "ok" }] }),
            },
            retry: () => Effect.succeed({ retry: false }),
            recoverContinuation: true,
            recoverOverflow: Effect.succeed(false),
            recoverSignature: Effect.succeed(false),
          })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(finish === "stop")
        const [message] = yield* SessionHistory.withParts(
          db,
          yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
        )
        expect(message?.data).toMatchObject({
          tokens: { input: 75, output: 220, reasoning: 0, cache: { read: 89_726, write: 249 } },
        })
        expect(message?.data).not.toHaveProperty("contextTokens")
        // Billed cost uses full billed tokens: (150 * 1 + 220 * 2 + 180_000 * 0.1 + 500 * 0.5) / 1_000_000 = 0.01884
        expect((message?.data as { cost?: number } | undefined)?.cost).toBeCloseTo(0.01884, 10)
      }),
  )
}

it.effect("returns Outcome.EmptyResponse for a stop or tool-calls response without visible text or tool calls", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "step",
        directory: "/project",
        version: "test",
      })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider: "test",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )

    const runAttempt = (events: readonly StreamEvent[]) =>
      Effect.gen(function* () {
        yield* llm.push(events)
        return yield* steps.attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID: SessionMessage.ID.create(),
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "hello" }),
            options: {},
            executeTool: () => Effect.die("no tools"),
          },
          retry: () => Effect.succeed({ retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
      })

    expect(
      yield* runAttempt(
        TestLLM.stop(
          StreamEvent.reasoningStart({ id: "r" }),
          StreamEvent.reasoningDelta({ id: "r", text: "thinking" }),
          StreamEvent.reasoningEnd({ id: "r" }),
        ),
      ),
    ).toMatchObject({ _tag: "EmptyResponse" })

    expect(yield* runAttempt(TestLLM.toolCalls())).toMatchObject({ _tag: "EmptyResponse" })

    expect(
      yield* runAttempt(
        TestLLM.stop(
          StreamEvent.toolCall({ id: "hosted-1", name: "web_search", input: { query: "q" }, providerExecuted: true }),
          StreamEvent.toolResult({
            id: "hosted-1",
            name: "web_search",
            providerExecuted: true,
            result: { type: "json", value: [] },
          }),
        ),
      ),
    ).toMatchObject({ _tag: "Completed", needsContinuation: false })
  }),
)
