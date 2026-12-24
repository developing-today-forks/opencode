import { describe, expect, test } from "bun:test"
import FastCheck from "fast-check"
import { Cause, DateTime, Effect, Exit, Logger } from "effect"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageUpdater, catchContentUpdateDecode } from "@opencode/core/session/message-updater"

const build = Agent.defaultID
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const assistantID = SessionMessage.ID.make("msg_assistant")
const sessionID = "ses_updater_test"

const makeAdapter = (existing?: SessionMessage.Assistant) => {
  const appended: Array<SessionMessage.Info> = []
  const updated: Array<SessionMessage.Assistant> = []
  const replaced: Array<ReadonlyArray<SessionMessage.AssistantContent>> = []
  const adapter: SessionMessageUpdater.Adapter = {
    getAgent: () => Effect.succeed(undefined),
    getModel: () => Effect.succeed(undefined),
    getLocation: () => Effect.die(new Error("not used")),
    getCurrentAssistant: () => Effect.succeed(undefined),
    getLatestAssistant: () => Effect.succeed(existing),
    getAssistant: () => Effect.succeed(existing),
    getShell: () => Effect.succeed(undefined),
    getCompaction: () => Effect.succeed(undefined),
    updateAssistant: (assistant) =>
      Effect.sync(() => {
        updated.push(assistant)
      }),
    appendAssistantPart: () => Effect.void,
    updateAssistantPart: () => Effect.void,
    replaceAssistantParts: (_messageID, parts) =>
      Effect.sync(() => {
        replaced.push(parts)
      }),
    updateShell: () => Effect.void,
    updateCompaction: () => Effect.void,
    appendMessage: (message) =>
      Effect.sync(() => {
        appended.push(message)
      }),
  }
  return { adapter, appended, updated, replaced }
}

const event = (input: Record<string, unknown>) => input as unknown as SessionEvent.DurableEvent
const durable = { aggregateID: sessionID, seq: 1, version: 1 }

const existingAssistant = () =>
  SessionMessage.Assistant.make({
    id: assistantID,
    type: "assistant",
    agent: build,
    model,
    content: [],
    time: { created: DateTime.makeUnsafe(0) },
  })

describe("SessionMessageUpdater unrepresentable timestamps (#2926)", () => {
  test("an event with created: 1e30 projects with the epoch instead of defecting", async () => {
    const { adapter, appended } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_1",
          type: "session.agent.selected",
          created: 1e30,
          durable,
          data: { sessionID, agent: Agent.ID.make("other") },
        }),
      ),
    )
    expect(appended).toHaveLength(1)
    expect(appended[0]?.type).toBe("agent-switched")
    expect(DateTime.toEpochMillis(appended[0]!.time.created)).toBe(0)
  })

  test("a step with a nanos-scale started falls back to the event time instead of defecting", async () => {
    const { adapter, appended } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_2",
          type: "session.step.started",
          created: 1000,
          durable,
          data: {
            sessionID,
            assistantMessageID: assistantID,
            agent: build,
            model,
            started: 1_760_000_000_000_000_000,
          },
        }),
      ),
    )
    expect(appended).toHaveLength(1)
    expect(appended[0]?.type).toBe("assistant")
    expect(DateTime.toEpochMillis(appended[0]!.time.created)).toBe(1000)
  })

  test("a retry with an unrepresentable at falls back to the event time instead of defecting", async () => {
    const { adapter, updated } = makeAdapter(existingAssistant())
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_3",
          type: "session.retry.scheduled",
          created: 3000,
          durable,
          data: { sessionID, assistantMessageID: assistantID, attempt: 2, at: 1e30, error: { name: "boom" } },
        }),
      ),
    )
    expect(updated).toHaveLength(1)
    expect(updated[0]?.retry?.attempt).toBe(2)
    expect(updated[0]?.retry && DateTime.toEpochMillis(updated[0].retry.at)).toBe(3000)
  })

  test("a fractional event timestamp truncates like the pre-#2936 Date conversion (#3123)", async () => {
    const { adapter, appended } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_3123_fractional",
          type: "session.agent.selected",
          created: 1700000000000.5,
          durable,
          data: { sessionID, agent: Agent.ID.make("other") },
        }),
      ),
    )
    expect(appended).toHaveLength(1)
    expect(appended[0]?.type).toBe("agent-switched")
    expect(DateTime.toEpochMillis(appended[0]!.time.created)).toBe(1700000000000)
  })

  test("a content update with an out-of-range reasoning time.created skips the replace instead of defecting (#3123)", async () => {
    const { adapter, replaced } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_3123_bad_reasoning",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: {
            sessionID,
            messageID: assistantID,
            content: [{ type: "reasoning", text: "thinking", time: { created: 1e30 } }],
          },
        }),
      ),
    )
    expect(replaced).toHaveLength(0)

    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_3123_good_reasoning",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: {
            sessionID,
            messageID: assistantID,
            content: [{ type: "reasoning", text: "thinking", time: { created: 5000 } }],
          },
        }),
      ),
    )
    expect(replaced).toHaveLength(1)
    expect(replaced[0]?.[0]).toMatchObject({ type: "reasoning", text: "thinking" })
  })

  test("a content update with stale-shape legacy content skips the replace instead of defecting", async () => {
    const { adapter, replaced } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_4",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: { sessionID, messageID: assistantID, content: [{ type: "bogus-legacy", text: 42 }] },
        }),
      ),
    )
    expect(replaced).toHaveLength(0)

    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_5",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: { sessionID, messageID: assistantID, content: [{ type: "text", text: "hi" }] },
        }),
      ),
    )
    expect(replaced).toHaveLength(1)
    expect(replaced[0]?.[0]).toMatchObject({ type: "text", text: "hi" })
  })
})

describe("SessionMessageUpdater representable fractional timestamps (#3123)", () => {
  test("an event with a fractional created projects the truncated time instead of the epoch", async () => {
    const { adapter, appended } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_6",
          type: "session.agent.selected",
          created: 1700000000000.5,
          durable,
          data: { sessionID, agent: Agent.ID.make("other") },
        }),
      ),
    )
    expect(appended).toHaveLength(1)
    expect(appended[0]?.type).toBe("agent-switched")
    expect(DateTime.toEpochMillis(appended[0]!.time.created)).toBe(1700000000000)
  })

  test("a content update with an out-of-range reasoning time skips the replace instead of defecting", async () => {
    const { adapter, replaced } = makeAdapter()
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_7",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: {
            sessionID,
            messageID: assistantID,
            content: [{ type: "reasoning", text: "thinking", time: { created: 1e30 } }],
          },
        }),
      ),
    )
    expect(replaced).toHaveLength(0)

    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_8",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: {
            sessionID,
            messageID: assistantID,
            content: [{ type: "reasoning", text: "thinking", time: { created: 4000 } }],
          },
        }),
      ),
    )
    expect(replaced).toHaveLength(1)
    expect(replaced[0]?.[0]).toMatchObject({ type: "reasoning", text: "thinking" })
  })
})

describe("SessionMessageUpdater content-update skip logging (#3203)", () => {
  test("a content update that cannot be decoded is skipped with a warning log, not silently", async () => {
    const { adapter, replaced } = makeAdapter()
    const entries: Array<{ level: string; message: string }> = []
    const logger = Logger.make((entry) => {
      entries.push({ level: String(entry.logLevel), message: String(entry.message) })
    })
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_3203_bad_content",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: { sessionID, messageID: assistantID, content: [{ type: "bogus-legacy", text: 42 }] },
        }),
      ).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(replaced).toHaveLength(0)
    expect(
      entries.some(
        (entry) =>
          entry.level === "Warn" &&
          entry.message.startsWith("session message content update skipped: content could not be decoded"),
      ),
    ).toBe(true)
  })

  test("an out-of-range part time is skipped with a warning log instead of defecting", async () => {
    const { adapter, replaced } = makeAdapter()
    const entries: Array<{ level: string; message: string }> = []
    const logger = Logger.make((entry) => {
      entries.push({ level: String(entry.logLevel), message: String(entry.message) })
    })
    await Effect.runPromise(
      SessionMessageUpdater.update(
        adapter,
        event({
          id: "evt_3203_bad_time",
          type: "session.message.content.updated",
          created: 4000,
          durable,
          data: {
            sessionID,
            messageID: assistantID,
            content: [{ type: "reasoning", text: "thinking", time: { created: 1e30 } }],
          },
        }),
      ).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(replaced).toHaveLength(0)
    expect(entries.some((entry) => entry.level === "Warn")).toBe(true)
  })
})

describe("SessionMessageUpdater content-update interruption (#3289)", () => {
  test("an interruption cause reaches the caller unchanged", () => {
    // Oracle: the exact interruption cause must remain the failed exit, not become a skipped update.
    const cause = Cause.interrupt()
    expect(
      Effect.runSyncExit(catchContentUpdateDecode(assistantID, Effect.failCause(cause))),
    ).toEqual(Exit.failCause(cause))
  })

  test("mixed interruption and defect causes log every defect before propagating interruption", () => {
    // Invariant: for every nonempty defect set paired with interruption, the complete cause is logged
    // and the interrupt still reaches the caller; no defect reason is silently filtered out.
    FastCheck.assert(
      FastCheck.property(
        FastCheck.array(FastCheck.string({ minLength: 1, maxLength: 24 }), { minLength: 1, maxLength: 3 }),
        (defects) => {
          const cause = defects.reduce((acc, defect) => Cause.combine(acc, Cause.die(defect)), Cause.interrupt())
          const entries: string[] = []
          const logger = Logger.make((entry) => entries.push(Bun.inspect(entry, { depth: 8 })))
          const exit = Effect.runSyncExit(
            catchContentUpdateDecode(assistantID, Effect.failCause(cause)).pipe(Effect.provide(Logger.layer([logger]))),
          )

          expect(exit).toEqual(Exit.failCause(Cause.interrupt()))
          expect(entries).toHaveLength(1)
          for (const defect of defects) expect(entries[0]).toContain(JSON.stringify(defect).slice(1, -1))
          expect(entries[0]).toContain(String(assistantID))
        },
      ),
      { numRuns: 32, seed: 3289 },
    )
  })
})
