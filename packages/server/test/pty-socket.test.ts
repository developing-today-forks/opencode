import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Queue } from "effect"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"
import { it } from "../../core/test/lib/effect"
import {
  makePtyOutbox,
  PTY_OUTBOX_OVERFLOW_CLOSE_CODE,
  type Outbound,
  runPtySocket,
  trackedPtySocketCount,
  withPtySocketTracked,
} from "../src/handlers/pty-socket"

const connection = Effect.gen(function* () {
  const inbound = yield* Queue.unbounded<string | Uint8Array, Socket.SocketError>()
  const outbox = yield* Queue.unbounded<Outbound>()
  const state = {
    opened: false,
    detached: false,
    received: [] as Array<string | Uint8Array>,
    written: [] as Outbound[],
  }
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(inbound).pipe(Effect.map((message) => [message] as const)),
      upgrade: Socket.SocketUpgradeError.unsupported,
    }),
    writer: Effect.succeed({
      write: (chunk) => Effect.sync(() => void state.written.push(chunk)),
      writeAll: (chunks) => Effect.sync(() => void state.written.push(...chunks)),
    }),
  })
  const run = runPtySocket({
    socket,
    outbox,
    onOpen: Effect.sync(() => {
      state.opened = true
    }),
    onMessage: (message) =>
      Effect.sync(() => {
        expect(state.opened).toBeTrue()
        state.received.push(message)
      }),
    detach: () => {
      state.detached = true
    },
  })
  return { inbound, outbox, state, run }
})

const fail = (reason: Socket.SocketError["reason"]) => new Socket.SocketError({ reason })

it.live("delivers input in order and detaches when the client closes", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    yield* Queue.offerAll(pty.inbound, ["a", "b"])
    yield* Queue.fail(pty.inbound, fail(new Socket.SocketCloseError({ code: 1000 })))

    expect(yield* Effect.exit(pty.run)).toEqual(Exit.void)
    expect(pty.state.received).toEqual(["a", "b"])
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("writes queued output through the close frame and detaches", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    const close = new Socket.CloseEvent(1000)
    yield* Queue.offerAll(pty.outbox, ["output", close, "after close"])

    expect(yield* Effect.exit(pty.run)).toEqual(Exit.void)
    expect(pty.state.written).toEqual(["output", close])
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("detaches when the socket fails while the outbox drain is blocked", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    yield* Queue.fail(pty.inbound, fail(new Socket.SocketReadError({ cause: new Error("reset") })))

    expect(Exit.hasDies(yield* Effect.exit(pty.run))).toBeTrue()
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("detaches when interrupted", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    const fiber = yield* Effect.forkChild(pty.run, { startImmediately: true })
    yield* Fiber.interrupt(fiber)

    expect(pty.state.opened).toBeTrue()
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("bounded outbox retains at most the byte bound, then queues an overflow close", () =>
  Effect.gen(function* () {
    const outbox = yield* makePtyOutbox(10)
    expect(outbox.offer("12345")).toBeTrue()
    expect(outbox.offer("12345")).toBeTrue()
    expect(outbox.queuedBytes()).toBe(10)
    expect(outbox.offer("x")).toBeFalse()
    expect(outbox.overflowed()).toBeTrue()
    expect(outbox.offer("more")).toBeFalse()
    expect(outbox.queuedBytes()).toBe(10)

    const first = yield* Queue.take(outbox.queue)
    outbox.release(first)
    const second = yield* Queue.take(outbox.queue)
    outbox.release(second)
    expect([first, second]).toEqual(["12345", "12345"])
    const close = yield* Queue.take(outbox.queue)
    expect(close).toBeInstanceOf(Socket.CloseEvent)
    expect((close as Socket.CloseEvent).code).toBe(PTY_OUTBOX_OVERFLOW_CLOSE_CODE)
    expect(outbox.queuedBytes()).toBe(0)
  }),
)

it.live("a single frame larger than the bound overflows immediately without being retained", () =>
  Effect.gen(function* () {
    const outbox = yield* makePtyOutbox(4)
    expect(outbox.offer("12345")).toBeFalse()
    expect(outbox.overflowed()).toBeTrue()
    expect(outbox.queuedBytes()).toBe(0)
    const close = yield* Queue.take(outbox.queue)
    expect(close).toBeInstanceOf(Socket.CloseEvent)
    expect((close as Socket.CloseEvent).code).toBe(PTY_OUTBOX_OVERFLOW_CLOSE_CODE)
  }),
)

it.live("stalled writer: retention stays bounded, overflow closes and detaches, other outboxes unaffected", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const inbound = yield* Queue.unbounded<string | Uint8Array, Socket.SocketError>()
    const outbox = yield* makePtyOutbox(16)
    const state = { detached: false, written: [] as Outbound[] }
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(inbound).pipe(Effect.map((message) => [message] as const)),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({
        write: (chunk) =>
          Effect.gen(function* () {
            yield* Deferred.await(gate)
            state.written.push(chunk)
          }),
        writeAll: () => Effect.die(new Error("runPtySocket writes frames one at a time")),
      }),
    })
    const fiber = yield* Effect.forkChild(
      runPtySocket({
        socket,
        outbox: outbox.queue,
        onDequeued: outbox.release,
        onMessage: () => Effect.void,
        detach: () => {
          state.detached = true
        },
      }),
      { startImmediately: true },
    )

    // The drain takes the first frame and blocks in the stalled writer.
    expect(outbox.offer("aaaa")).toBeTrue()
    yield* Effect.sleep("50 millis")
    // Four more frames fill the bound exactly while the writer is stalled.
    for (const chunk of ["bbbb", "cccc", "dddd", "eeee"]) expect(outbox.offer(chunk)).toBeTrue()
    expect(outbox.queuedBytes()).toBe(16)
    // The next frame overflows: dropped, not retained, and a close is queued behind the retained output.
    expect(outbox.offer("ffff")).toBeFalse()
    expect(outbox.offer("gggg")).toBeFalse()
    expect(outbox.queuedBytes()).toBe(16)

    yield* Deferred.succeed(gate, undefined)
    expect(yield* Fiber.await(fiber)).toEqual(Exit.void)
    expect(state.written.slice(0, 5)).toEqual(["aaaa", "bbbb", "cccc", "dddd", "eeee"])
    const close = state.written[5]
    expect(close).toBeInstanceOf(Socket.CloseEvent)
    expect((close as Socket.CloseEvent).code).toBe(PTY_OUTBOX_OVERFLOW_CLOSE_CODE)
    expect(state.detached).toBeTrue()

    // Overflow is per-connection: an independent outbox for another subscriber still delivers.
    const other = yield* makePtyOutbox(16)
    expect(other.offer("ok")).toBeTrue()
    expect(other.overflowed()).toBeFalse()
  }),
)

it.live("overflow with a permanently stalled writer detaches at the deadline without delivery", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const inbound = yield* Queue.unbounded<string | Uint8Array, Socket.SocketError>()
    const outbox = yield* makePtyOutbox(4)
    const state = { detached: false, written: [] as Outbound[] }
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(inbound).pipe(Effect.map((message) => [message] as const)),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({
        write: (chunk) =>
          Effect.gen(function* () {
            // The gate is never released: this writer never accepts another frame.
            yield* Deferred.await(gate)
            state.written.push(chunk)
          }),
        writeAll: () => Effect.die(new Error("runPtySocket writes frames one at a time")),
      }),
    })
    const fiber = yield* Effect.forkChild(
      runPtySocket({
        socket,
        outbox: outbox.queue,
        onDequeued: outbox.release,
        onOverflow: outbox.whenOverflowed,
        overflowDetachAfterMs: 100,
        onMessage: () => Effect.void,
        detach: () => {
          state.detached = true
        },
      }),
      { startImmediately: true },
    )

    // The drain takes the first frame and blocks in the stalled writer for good.
    expect(outbox.offer("aaaa")).toBeTrue()
    yield* Effect.sleep("50 millis")
    // Refill the bound, then overflow: the close frame is queued but can never be delivered.
    expect(outbox.offer("bbbb")).toBeTrue()
    expect(outbox.offer("cccc")).toBeFalse()
    expect(outbox.overflowed()).toBeTrue()

    // The overflow deadline detaches the connection even though nothing was ever written.
    expect(yield* Fiber.await(fiber)).toEqual(Exit.void)
    expect(state.written).toEqual([])
    expect(state.detached).toBeTrue()
  }),
)

const shutdownHandle = () => ({ close: () => {}, terminate: Effect.void })

it.live("withPtySocketTracked untracks after a successful run", () =>
  Effect.gen(function* () {
    yield* withPtySocketTracked(
      shutdownHandle(),
      Effect.sync(() => {
        expect(trackedPtySocketCount()).toBe(1)
      }),
    )
    expect(trackedPtySocketCount()).toBe(0)
  }),
)

// Regression test for #2454: an attach failure outside the two caught tags (or any other
// failure after registration) must not leak the shutdown handle — before the fix the only
// untrack was an ensuring on the later runPtySocket call, which a failed attach never reached.
it.live("withPtySocketTracked untracks when the wrapped effect fails", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      withPtySocketTracked(shutdownHandle(), Effect.fail(new Error("attach failed outside the caught tags"))),
    )
    expect(Exit.isFailure(exit)).toBeTrue()
    expect(trackedPtySocketCount()).toBe(0)
  }),
)

it.live("withPtySocketTracked untracks when the wrapped effect is interrupted", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(withPtySocketTracked(shutdownHandle(), Effect.never))
    yield* Effect.sleep("10 millis")
    expect(trackedPtySocketCount()).toBe(1)
    yield* Fiber.interrupt(fiber)
    expect(trackedPtySocketCount()).toBe(0)
  }),
)

// A reverse proxy drops a WebSocket that carries nothing for its read timeout, so a quiet terminal needs traffic.
it.effect("writes the keepalive frame only while no other output was written for its interval", () =>
  Effect.gen(function* () {
    const outbox = yield* Queue.unbounded<Outbound>()
    const written: Outbound[] = []
    const socket = Socket.make({
      reader: Effect.succeed({ pull: Effect.never, upgrade: Socket.SocketUpgradeError.unsupported }),
      writer: Effect.succeed({
        write: (chunk) => Effect.sync(() => void written.push(chunk)),
        writeAll: (chunks) => Effect.sync(() => void written.push(...chunks)),
      }),
    })
    const fiber = yield* Effect.forkChild(
      runPtySocket({
        socket,
        outbox,
        onMessage: () => Effect.void,
        detach: () => {},
        keepalive: { frame: "keepalive", interval: "20 seconds" },
      }),
      { startImmediately: true },
    )

    yield* TestClock.adjust("19 seconds")
    expect(written).toEqual([])
    yield* TestClock.adjust("1 second")
    expect(written).toEqual(["keepalive"])

    yield* TestClock.adjust("10 seconds")
    yield* Queue.offer(outbox, "output")
    yield* Effect.yieldNow
    yield* TestClock.adjust("19 seconds")
    expect(written).toEqual(["keepalive", "output"])
    yield* TestClock.adjust("1 second")
    expect(written).toEqual(["keepalive", "output", "keepalive"])

    yield* Fiber.interrupt(fiber)
  }),
)
