import { describe, expect } from "bun:test"
import { AmazonBedrock } from "@opencode/ai/providers/amazon-bedrock"
import { anthropic } from "@opencode/ai/providers/anthropic"
import { openai } from "@opencode/ai/providers/openai"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Document, Info } from "@opencode/schema/config"
import { Event } from "@opencode/schema/event"
import { Goal } from "@opencode/schema/goal"
import type { Rpc } from "@opencode/schema/rpc"
import { RpcClientRuntime } from "../../../client/src/effect/rpc"
import { Money } from "@opencode/schema/money"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { WarmingPlugin } from "@opencode/core/plugin/warming"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/schema/session-message"
import {
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_warming_test")
const directory = AbsolutePath.make("/project")
const model = Model.Info.default(Provider.ID.make("test"), Model.ID.make("test-model"))

const session = Session.Info.make({
  id: sessionID,
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory }),
})

const context: SessionContext = {
  sessionID,
  agent: Agent.ID.make("build"),
  model: { id: model.id, providerID: model.providerID },
  system: [],
  messages: [],
  tools: {},
  options: {},
}

const hit = { read: 1000, write: 10 }
const miss = { read: 0, write: 1000 }
const unreported = { read: 0, write: 0 }

type RunOptions = {
  readonly language?: ModelResolver.Resolved["model"]
  readonly offset?: { millis: number }
}

/**
 * Runs the warming plugin with the given top-level `warming` and a catalog holding the test model's `cache`. Each ping
 * reports the next cache usage in `usage` and takes `ping` to respond.
 */
const run = Effect.fnUntraced(function* (
  warming: unknown,
  cache?: Provider.Cache,
  usage: ReadonlyArray<typeof hit> = [],
  ping = Duration.zero,
  archived = false,
  scope: Partial<Session.Info> = {},
  initialGoal: Goal.State | null = null,
  { language = anthropic().model("test-model"), offset }: RunOptions = {},
) {
  const warms: number[] = []
  let lookups = 0
  let stored = Session.Info.make({
    ...session,
    ...scope,
    ...(archived ? { time: { ...session.time, archived: DateTime.makeUnsafe(0) } } : {}),
  })
  const base = yield* Effect.service(Clock.Clock)
  const clock: Clock.Clock = {
    ...base,
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + (offset?.millis ?? 0),
    currentTimeMillis: base.currentTimeMillis.pipe(Effect.map((now) => now + (offset?.millis ?? 0))),
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(offset?.millis ?? 0) * 1_000_000n,
    currentTimeNanos: base.currentTimeNanos.pipe(Effect.map((now) => now + BigInt(offset?.millis ?? 0) * 1_000_000n)),
  }
  const archivedAt = yield* Ref.make<DateTime.Utc | undefined>(undefined)
  const events = yield* Queue.unbounded<
    | SessionEvent.Execution.Succeeded
    | SessionEvent.Execution.Failed
    | SessionEvent.Execution.Interrupted
    | SessionEvent.MetadataUpdated
    | SessionEvent.Compaction.Failed
    | SessionEvent.Archived
    | SessionEvent.Deleted
    | SessionEvent.Moved
  >()
  let goal = initialGoal
  let goalUnavailable = false
  let goalLookups = 0
  let holdGoalRead = false
  let interruptedGoalReads = 0
  const goalReadStarted = yield* Deferred.make<void>()
  const goalReadReleased = yield* Deferred.make<void>()
  const scheduled: number[] = []
  const logger = Logger.layer([
    Logger.make(({ message }) => {
      const messages = Array.isArray(message) ? message : [message]
      if (messages.includes("scheduled session warming")) scheduled.push(1)
    }),
  ])
  const goalEvents = yield* Queue.unbounded<Rpc.EventPayload<typeof Goal.Definition, "changed">>()
  const rpc = Object.assign(
    RpcClientRuntime.make(
      (input) => {
        if (input.rpcID !== Goal.Definition.id || input.method !== "get") return Effect.die("unexpected RPC call")
        goalLookups++
        if (goalUnavailable)
          return Effect.fail({ type: "rpc.unavailable" as const, message: "goal fixture unavailable" })
        const snapshot = goal
        return Deferred.succeed(goalReadStarted, undefined).pipe(
          Effect.andThen(holdGoalRead ? Deferred.await(goalReadReleased) : Effect.void),
          Effect.as({ output: snapshot }),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interruptedGoalReads++
            }),
          ),
        )
      },
      () => Stream.fromQueue(goalEvents),
    ),
    { register: () => Effect.die("unused rpc.register") },
  )
  const hooks = new Map<string, (input: SessionContext) => Effect.Effect<void>>()
  const config = yield* WarmingPlugin.Plugin.effect(
    host({
      rpc,
      model: {
        list: () =>
          Effect.sync(() => {
            lookups++
            return { location: { directory }, data: [{ ...model, settings: { cache } }] }
          }),
        default: () => Effect.die("unused model.default"),
        transform: () => Effect.die("unused model.transform"),
        reload: () => Effect.die("unused model.reload"),
      },
      // host() already applies the requested event-type filter.
      event: { subscribe: () => Stream.fromQueue(events) },
      session: {
        get: () =>
          Ref.get(archivedAt).pipe(
            Effect.map((time) =>
              time ? Session.Info.make({ ...stored, time: { ...stored.time, archived: time } }) : stored,
            ),
          ),
        generate: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              const cache = usage[warms.length] ?? unreported
              warms.push(now / 60_000)
              return { text: "OK", tokens: { input: 0, output: 1, reasoning: 0, cache }, cost: Money.USD.zero }
            }),
            Effect.tap(() => Effect.sleep(ping)),
          ),
        hook: (name, callback) => {
          hooks.set(name, callback as (input: SessionContext) => Effect.Effect<void>)
          return Effect.succeed({ dispose: Effect.void })
        },
      },
    }),
  ).pipe(
    Effect.andThen(Config.Test),
    Effect.provide(logger),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Clock.Clock, clock),
        Config.testLayer([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ warming }) })]),
        Layer.mock(ModelResolver.Service, {
          resolveModel: (selected) =>
            Effect.succeed({
              model: language,
              ref: Model.Ref.make({ id: selected.id, providerID: selected.providerID }),
              capabilities: selected.capabilities,
              cost: selected.cost,
              limit: selected.limit,
              cache: selected.settings?.cache,
            }),
        }),
      ),
    ),
  )
  const hook = (name: string) => {
    const callback = hooks.get(name)
    return callback
      ? callback({ ...context }).pipe(Effect.provide(logger), Effect.provideService(Clock.Clock, clock))
      : Effect.die(`warming plugin did not register a ${name} hook`)
  }
  const durable = { aggregateID: sessionID, seq: Event.Seq.make(0), version: Event.Version.make(1) }
  const emit = (event: Effect.Effect<void>) => event.pipe(Effect.andThen(Effect.yieldNow))
  /** A request being sent: the step's context hook. */
  const send = hook("context")
  /** A compaction request being sent. */
  const compact = hook("compaction")
  /** A generate request being sent. */
  const generate = hook("generate")
  /** The turn ending. */
  const end = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.execution.succeeded",
      data: { sessionID },
    }),
  )
  /** The turn failing. */
  const fail = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.execution.failed",
      data: { sessionID, error: { type: "provider.error", message: "boom" } },
    }),
  )
  /** The compaction ending without a summary. */
  const compactionFailed = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.compaction.failed",
      data: { sessionID, reason: "auto", error: { type: "compaction.failed", message: "no summary" } },
    }),
  )
  const archive = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => Ref.set(archivedAt, DateTime.makeUnsafe(now))),
    Effect.andThen(
      emit(
        Queue.offer(events, {
          id: Event.ID.create(),
          created: 0,
          durable,
          type: "session.archived",
          data: { sessionID },
        }),
      ),
    ),
  )
  const unarchive = Ref.set(archivedAt, undefined).pipe(Effect.andThen(Effect.yieldNow))
  const remove = emit(
    Queue.offer(events, { id: Event.ID.create(), created: 0, durable, type: "session.deleted", data: { sessionID } }),
  )
  // Deliberately leave get() unchanged: the archive event itself must stop the
  // loop, even before a refreshed session snapshot is available.
  const archiveEvent = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.archived",
      data: { sessionID },
    }),
  )
  const cancel = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.execution.interrupted",
      data: { sessionID, reason: "user" },
    }),
  )
  const setMetadata = (metadata: Session.Info["metadata"]) =>
    Effect.sync(() => {
      stored = Session.Info.make({ ...stored, metadata })
    }).pipe(
      Effect.andThen(
        emit(
          Queue.offer(events, {
            id: Event.ID.create(),
            created: 0,
            durable,
            type: "session.metadata.updated",
            data: { sessionID, metadata: metadata ?? {} },
          }),
        ),
      ),
    )
  const goalChanged = (next: Goal.State | null, target = sessionID) =>
    emit(
      Queue.offer(goalEvents, {
        id: Event.ID.create(),
        created: 0,
        type: "rpc.opencode.goal.changed",
        location: Location.Ref.make({ directory }),
        data: { sessionID: target, goal: next },
      }),
    )
  const goalSnapshot = (next: Goal.State | null) =>
    Effect.sync(() => {
      goal = next
    })
  /** The session moving to `to`; the plugin instance's own Location is the test host's `/workspace`. */
  const move = (to: string) =>
    emit(
      Queue.offer(events, {
        id: Event.ID.create(),
        created: 0,
        durable,
        type: "session.moved",
        data: {
          sessionID,
          location: Location.Ref.make({ directory: AbsolutePath.make(to) }),
          projectID: Project.ID.global,
        },
      }),
    )
  /** One whole turn whose response ends right away. */
  const turn = send.pipe(Effect.andThen(end))
  const at = (minutes: number) => TestClock.setTime(minutes * 60_000).pipe(Effect.andThen(Effect.yieldNow))
  const setWarming = (warming: unknown) =>
    config.setEntries([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ warming }) })])
  const setArchived = Effect.sync(() => {
    stored = Session.Info.make({ ...stored, time: { ...stored.time, archived: DateTime.makeUnsafe(0) } })
  })
  return {
    warms,
    send,
    end,
    fail,
    compact,
    compactionFailed,
    generate,
    unarchive,
    move,
    remove,
    archive,
    archiveEvent,
    turn,
    at,
    setWarming,
    setArchived,
    cancel,
    setMetadata,
    goalChanged,
    goalSnapshot,
    goalLookups: () => goalLookups,
    interruptedGoalReads: () => interruptedGoalReads,
    scheduled: () => scheduled.length,
    holdGoalRead: Effect.sync(() => {
      holdGoalRead = true
    }),
    goalReadStarted: Deferred.await(goalReadStarted),
    releaseGoalRead: Deferred.succeed(goalReadReleased, undefined),
    goalUnavailable: Effect.sync(() => {
      goalUnavailable = true
    }),
    setOutcome: (outcome: Session.Info["outcome"]) =>
      Effect.sync(() => {
        stored = Session.Info.make({ ...stored, outcome })
      }),
    lookups: () => lookups,
  }
})

describe("WarmingPlugin native Goal completion", () => {
  const goal = (status: Goal.Status) =>
    Goal.State.make({
      id: "goal_fixture",
      objective: "fixture objective",
      status,
      rounds: 0,
      maxRounds: 50,
      boot: "fixture",
      updatedAt: 0,
    })
  const optIn = { cacheWarming: { enabled: true, sessionID } }
  // Oracle: native Goal.status=complete is a hard stop, just like accepted Done.
  for (const optedIn of [false, true]) {
    it.effect(`does not arm a completed native Goal (opt-in ${optedIn})`, () =>
      Effect.gen(function* () {
        const warming = yield* run(
          true,
          undefined,
          [hit],
          Duration.zero,
          false,
          { metadata: optedIn ? optIn : {} },
          goal("complete"),
        )
        yield* warming.turn
        yield* warming.at(4)
        expect(warming.scheduled()).toBe(0)
        expect(warming.warms).toEqual([])
      }),
    )
  }
  it.effect("a hanging native Goal lookup cannot stall a real request beyond half a second", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.holdGoalRead
      const request = yield* warming.send.pipe(Effect.forkChild({ startImmediately: true }))
      yield* warming.goalReadStarted
      yield* TestClock.adjust("500 millis")
      yield* Effect.yieldNow
      expect(request.pollUnsafe()?._tag).toBe("Success")
      expect(warming.interruptedGoalReads()).toBe(1)
      expect(warming.scheduled()).toBe(0)
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("completion during an earlier Goal read cannot arm after that stale read returns", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, { metadata: optIn })
      yield* warming.holdGoalRead
      const request = yield* warming.send.pipe(Effect.forkChild({ startImmediately: true }))
      yield* warming.goalReadStarted
      yield* warming.goalSnapshot(goal("complete"))
      yield* warming.goalChanged(goal("complete"))
      yield* warming.releaseGoalRead
      yield* Fiber.join(request)
      yield* warming.at(4)
      expect(warming.scheduled()).toBe(0)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("native Goal changed completion cancels an overdue opted-in loop before request end", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [hit], Duration.zero, false, { metadata: optIn })
      yield* warming.send
      yield* warming.at(4)
      // Deliberately keep get() unchanged: the typed completion event itself stops the loop.
      yield* warming.goalChanged(goal("complete"))
      yield* warming.end
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("rechecks a native Goal snapshot before spending even without a changed event", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.turn
      yield* warming.goalSnapshot(goal("complete"))
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("native Goal active/paused events do not stop warming and a cleared Goal can rearm", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit])
      yield* warming.goalSnapshot(goal("active"))
      yield* warming.turn
      yield* warming.goalChanged(goal("active"))
      yield* warming.goalSnapshot(goal("paused"))
      yield* warming.goalChanged(goal("paused"))
      yield* warming.at(4)
      expect(warming.scheduled()).toBe(1) // Positive control: the real arming log is observable.
      expect(warming.warms).toEqual([4])
      yield* warming.goalSnapshot(goal("complete"))
      yield* warming.goalChanged(goal("complete"))
      yield* warming.at(8)
      expect(warming.warms).toEqual([4])
      yield* warming.goalSnapshot(null)
      yield* warming.turn
      yield* warming.at(12)
      expect(warming.warms).toEqual([4, 12])
    }),
  )
  it.effect("does not query native Goal state when model warming is off", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { warming: false }, [hit])
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.goalLookups()).toBe(0)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("another session's native Goal completion does not stop this session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.turn
      yield* warming.goalChanged(goal("complete"), Session.ID.make("ses_other"))
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
    }),
  )
  it.effect("an unreadable native Goal stops warming without failing the real request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.goalUnavailable
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
})

describe("WarmingPlugin session scope", () => {
  // Oracle: explicit creation intent/accepted completion excludes one-off work,
  // while a normal primary turn remains warm under the same model settings.
  for (const [name, scope] of Object.entries<Partial<Session.Info>>({
    fork: { fork: { sessionID, boundary: { type: "through", messageID: SessionMessage.ID.make("msg_boundary") } } },
    tool: { metadata: { openchamber: { kind: "operator-child", parentID: "ses_parent" } } },
    scheduled: { metadata: { openchamber: { kind: "scheduled" } } },
    automationChild: { parentID: Session.ID.make("ses_automation_parent") },
    inheritedOptIn: {
      parentID: Session.ID.make("ses_parent"),
      metadata: { cacheWarming: { enabled: true, sessionID: "ses_parent" } },
    },
    workflow: { metadata: { openchamber: { kind: "workflow-agent" } } },
    completed: { metadata: { openchamber: { work: { state: "done" } } } },
    cancelled: { outcome: "interrupted" },
  })) {
    it.effect(`does not warm ${name} sessions after their result`, () =>
      Effect.gen(function* () {
        const warming = yield* run(true, undefined, [hit], Duration.zero, false, scope)
        yield* warming.turn
        yield* warming.at(4)
        expect(warming.warms).toEqual([])
      }),
    )
  }
  it.effect("leaves configured primary sessions warm after ordinary success", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
    }),
  )
  it.effect("stops the current warming window on user cancellation", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.turn
      yield* warming.at(2)
      yield* warming.cancel
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("stops when the user accepts session completion, not a suggestion", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit])
      yield* warming.turn
      yield* warming.setMetadata({ openchamber: { work: { state: "open", suggestDoneAt: 1 } } })
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
      yield* warming.setMetadata({ openchamber: { work: { state: "done", doneAt: 5 } } })
      yield* warming.at(8)
      expect(warming.warms).toEqual([4])
    }),
  )
  it.effect("stops a primary window on explicit opt-out", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit])
      yield* warming.turn
      yield* warming.setMetadata({ cacheWarming: { enabled: false, sessionID } })
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("keeps an explicitly opted-in cancelled window", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, {
        metadata: { cacheWarming: { enabled: true, sessionID } },
      })
      yield* warming.turn
      yield* warming.cancel
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
    }),
  )
  it.effect("allows an explicitly opted-in worker but still respects model off", () =>
    Effect.gen(function* () {
      const scope = { parentID: sessionID, metadata: { cacheWarming: { enabled: true, sessionID } } }
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, scope)
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
      const off = yield* run(false, undefined, [hit], Duration.zero, false, scope)
      yield* off.turn
      yield* off.at(8)
      expect(off.warms).toEqual([])
    }),
  )
})

// Review probes use accepted completion, not a model's inferred done state.
describe("WarmingPlugin accepted completion and resume", () => {
  const optIn = { cacheWarming: { enabled: true, sessionID } }
  it.effect("a resumed primary warms after its first successful request following cancellation", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, { outcome: "interrupted" })
      yield* warming.send
      yield* warming.setOutcome("succeeded")
      yield* warming.end
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
    }),
  )
  it.effect("done cancels a regular loop waiting on a request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [hit])
      yield* warming.send
      yield* warming.at(4.5)
      yield* warming.setMetadata({ openchamber: { work: { state: "done" } } })
      yield* warming.at(4.75)
      yield* warming.end
      yield* warming.at(4.8)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("cancellation cancels a regular loop waiting on a request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [hit])
      yield* warming.send
      yield* warming.at(4.5)
      yield* warming.cancel
      yield* warming.at(4.75)
      yield* warming.end
      yield* warming.at(4.8)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("accepted done overrides self-bound opt-in at scheduling", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, {
        metadata: { ...optIn, openchamber: { work: { state: "done" } } },
      })
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("accepted done stops an already-armed opted-in window", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, { metadata: optIn })
      yield* warming.turn
      yield* warming.at(2)
      yield* warming.setMetadata({ ...optIn, openchamber: { work: { state: "done" } } })
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("accepted done cannot release an overdue opted-in ping", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [hit], Duration.zero, false, { metadata: optIn })
      yield* warming.send
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
      yield* warming.setMetadata({ ...optIn, openchamber: { work: { state: "done" } } })
      yield* warming.at(4.75)
      yield* warming.end
      yield* warming.at(4.8)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("normal root Lead session with open work remains warm", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, {
        agent: Agent.ID.make("lead"),
        metadata: { openchamber: { kind: "primary", work: { state: "open" } } },
      })
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
    }),
  )
  it.effect("self-bound opt-in cannot override model-level off", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { warming: false }, [hit], Duration.zero, false, { metadata: optIn })
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  for (const stop of ["archiveEvent", "remove"] as const) {
    it.effect(`self-bound opt-in cannot override ${stop}`, () =>
      Effect.gen(function* () {
        const warming = yield* run(true, undefined, [hit], Duration.zero, false, { metadata: optIn })
        yield* warming.turn
        yield* warming.at(2)
        yield* warming[stop]
        yield* warming.at(4)
        expect(warming.warms).toEqual([])
      }),
    )
  }
  it.effect("a fork cannot inherit a parent's explicit opt-in", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, {
        fork: {
          sessionID: Session.ID.make("ses_parent"),
          boundary: { type: "through", messageID: SessionMessage.ID.make("msg_boundary") },
        },
        metadata: { cacheWarming: { enabled: true, sessionID: "ses_parent" } },
      })
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )
  it.effect("copied opt-out is also bound to its original session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit], Duration.zero, false, {
        metadata: { cacheWarming: { enabled: false, sessionID: "ses_parent" } },
      })
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
    }),
  )
})

describe("WarmingPlugin interval", () => {
  // Oracle: archived sessions do no warming preflight or generation work.
  it.effect("does not schedule warming for an already archived session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [], Duration.zero, true)
      yield* warming.turn
      expect(warming.lookups()).toBe(0)
      yield* warming.at(4)
      expect(warming.warms).toEqual([])
    }),
  )

  // Oracle: the archive event cancels the pending loop before the next ping,
  // even when session.get still returns the pre-archive snapshot.
  it.effect("stops on archive before the next ping", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit])
      yield* warming.turn
      expect(warming.lookups()).toBeGreaterThan(0)
      yield* warming.at(2)
      yield* warming.archiveEvent
      yield* warming.at(4)
      yield* warming.at(8)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("does not generate when the current session snapshot becomes archived", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit])
      yield* warming.turn
      yield* warming.at(2)
      yield* warming.setArchived
      yield* warming.at(4)
      yield* warming.at(8)
      expect(warming.warms).toEqual([])
    }),
  )

  // Oracle: disabling current config stops an existing idle loop, even without
  // a new request hook. Its previously captured settings are not authority.
  it.effect("stops an idle loop before its next ping when global warming turns off", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit])
      yield* warming.turn
      yield* warming.at(4)
      expect(warming.warms).toEqual([4])
      yield* warming.setWarming(false)
      yield* warming.at(8)
      yield* warming.at(12)
      expect(warming.warms).toEqual([4])
    }),
  )

  it.effect("preserves an explicit model warming opt-in when global warming turns off", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { warming: true }, [hit, hit])
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.setWarming(false)
      yield* warming.at(8)
      expect(warming.warms).toEqual([4, 8])
    }),
  )
  it.effect("warms at 90% of the model's cache.ttl by default", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.turn
      for (const minutes of [4, 4.5, 9]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )

  it.effect("doesn't warm a cache that outlives the warming window", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "1h" })
      yield* warming.turn
      for (const minutes of [4, 27, 54]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )

  for (const ttl of ["20m", "21m"] as const) {
    it.effect(`skips auto warming when a ${ttl} cache covers the 20-minute window`, () =>
      Effect.gen(function* () {
        const warming = yield* run({ duration: "20 minutes" }, { ttl })
        yield* warming.turn
        for (const minutes of [18, 18.9, 20]) yield* warming.at(minutes)
        expect(warming.warms).toEqual([])
      }),
    )
  }

  it.effect("keeps an explicit interval even when the cache outlives the window", () =>
    Effect.gen(function* () {
      const warming = yield* run({ interval: "2 minutes" }, { ttl: "1h" })
      yield* warming.turn
      for (const minutes of [2, 4]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([2, 4])
    }),
  )

  it.effect("skips implicit-cache models with an automatic interval", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [], Duration.zero, false, {}, null, {
        language: openai().model("gpt-test"),
      })
      yield* warming.turn
      for (const minutes of [4, 8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("warms implicit-cache models with an explicit interval", () =>
    Effect.gen(function* () {
      const warming = yield* run({ interval: "10 minutes" }, undefined, [], Duration.zero, false, {}, null, {
        language: openai().model("gpt-test"),
      })
      yield* warming.turn
      for (const minutes of [10, 20]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([10, 20])
    }),
  )

  it.effect("skips non-Claude Converse models without explicit caching", () =>
    Effect.gen(function* () {
      const converse = AmazonBedrock.model("amazon.nova-lite-v1:0", { apiKey: "fixture" })
      const warming = yield* run(true, undefined, [], Duration.zero, false, {}, null, {
        language: converse,
      })
      yield* warming.turn
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("warms supported Claude Converse models without declared tool targets", () =>
    Effect.gen(function* () {
      const converse: ModelResolver.Resolved["model"] = {
        ...AmazonBedrock.model("us.anthropic.claude-sonnet-4-5-20250929-v1:0", { apiKey: "fixture" }),
        capabilities: { cache: { explicit: { targets: ["system", "messages"] } } },
      }
      const warming = yield* run(true, undefined, [], Duration.zero, false, {}, null, {
        language: converse,
      })
      yield* warming.turn
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8])
    }),
  )

  it.effect("uses the shortest capability TTL for automatic warming", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [], Duration.zero, false, {}, null, {
        language: anthropic().model("claude-haiku-4-5"),
      })
      yield* warming.turn
      for (const minutes of [4, 4.5, 9]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )
})

describe("WarmingPlugin cache miss", () => {
  it.effect("keeps warming after a ping hits the cache", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit, hit])
      yield* warming.turn
      for (const minutes of [4, 8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8, 12])
    }),
  )

  it.effect("stops warming after a ping misses the cache", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, miss, hit])
      yield* warming.turn
      for (const minutes of [4, 8, 12, 16]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8])
    }),
  )

  it.effect("resumes warming on the next real request after a miss", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [miss, hit, hit])
      yield* warming.turn
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      yield* warming.turn
      for (const minutes of [12, 16]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 12, 16])
    }),
  )

  it.effect("doesn't count a ping without cache usage as a miss", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [unreported, unreported])
      yield* warming.turn
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8])
    }),
  )

  it.effect("keeps warming when a request is sent while a missed ping responds", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [miss, hit], Duration.seconds(30))
      yield* warming.turn
      yield* warming.at(4.5)
      yield* warming.at(4.75)
      yield* warming.turn
      for (const minutes of [5, 9.25]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9.25])
    }),
  )
})

describe("WarmingPlugin timing", () => {
  it.effect("counts the interval from when the request was sent, not when its response ended", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(1)
      yield* warming.end
      for (const minutes of [4.5, 5.5]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5])
    }),
  )

  it.effect("counts the next interval from when a ping was sent", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [], Duration.seconds(30))
      yield* warming.turn
      for (const minutes of [4.5, 9, 9.5]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )

  it.effect("waits for a request running at the due time, then pings while the cache lasts", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
      yield* warming.at(4.75)
      yield* warming.end
      for (const minutes of [9, 9.25]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.75, 9.25])
    }),
  )

  it.effect("skips a late ping after the cache expires during sleep", () =>
    Effect.gen(function* () {
      const offset = { millis: 0 }
      const warming = yield* run(true, { ttl: "5m" }, [], Duration.zero, false, {}, null, { offset })
      yield* warming.turn
      offset.millis = 10 * 60_000
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("stops warming when a request outlasts the cache, until the next request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(6)
      yield* warming.end
      yield* warming.at(15)
      expect(warming.warms).toEqual([])
      yield* warming.turn
      yield* warming.at(19.5)
      expect(warming.warms).toEqual([19.5])
    }),
  )
})

describe("WarmingPlugin lifecycle", () => {
  it.effect("keeps one loop when warming is turned off and on again before the next ping", () =>
    Effect.gen(function* () {
      const cache: { warming: boolean } = { warming: true }
      const warming = yield* run(false, cache, [], Duration.seconds(30))
      yield* warming.turn
      yield* warming.at(1)
      cache.warming = false
      yield* warming.turn
      yield* warming.at(2)
      cache.warming = true
      yield* warming.turn
      for (let minutes = 3; minutes <= 40; minutes++) yield* warming.at(minutes)
      expect(warming.warms).toEqual([6, 10, 14, 18, 22, 26, 30])
    }),
  )

  it.effect("doesn't ping during a running compaction", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.compact
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
      yield* warming.at(4.75)
      yield* warming.compactionFailed
      for (const minutes of [9, 9.25]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.75, 9.25])
    }),
  )

  it.effect("stops warming when execution fails, and resumes on the next request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.send
      yield* warming.fail
      for (const minutes of [8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4])
      yield* warming.turn
      for (const minutes of [16, 20]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 16, 20])
    }),
  )

  it.effect("does not ping when a request fails after the interval is due", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
      yield* warming.at(4.75)
      yield* warming.fail
      yield* warming.at(9)
      expect(warming.warms).toEqual([])
      yield* warming.generate
      yield* warming.at(13.5)
      expect(warming.warms).toEqual([13.5])
    }),
  )

  it.effect("stops warming an archived session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.archive
      for (const minutes of [8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4])
    }),
  )

  it.effect("stops warming when archived while a request is running", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.archive
      yield* warming.at(4.5)
      yield* warming.end
      yield* warming.at(9)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("does not schedule warming for an archived session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.archive
      yield* warming.turn
      yield* warming.compact
      yield* warming.compactionFailed
      yield* warming.generate
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("does not auto-start warming on unarchive, and resumes on the next request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.archive
      yield* warming.at(8)
      yield* warming.unarchive
      for (const minutes of [12, 16]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4])
      yield* warming.turn
      for (const minutes of [20, 24]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 20, 24])
    }),
  )

  it.effect("stops warming a deleted session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.remove
      for (const minutes of [8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4])
    }),
  )

  it.effect("stops warming a session that moves to another location", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.move("/elsewhere")
      for (const minutes of [8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4])
    }),
  )

  it.effect("keeps warming a session that moves to this location", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.move("/workspace")
      for (const minutes of [8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8, 12])
    }),
  )

  it.effect("stops every loop when the plugin closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const warming = yield* run(true).pipe(Scope.provide(scope))
      yield* warming.turn
      yield* Scope.close(scope, Exit.void)
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )
})
