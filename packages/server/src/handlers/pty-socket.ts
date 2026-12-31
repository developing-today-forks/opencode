import { LocationLifecycle } from "@opencode/core/location-lifecycle"
import { Deferred, Duration, Effect, Option, Queue } from "effect"
import { Socket } from "effect/socket"

export type Outbound = string | Uint8Array | Socket.CloseEvent

// Live per-connection output buffering is bounded by retained bytes, not by the writer's pace.
// A PTY producer is synchronous (the onData callback) and cannot be backpressured, so the bound is
// enforced at offer time: once the queued bytes would exceed PTY_OUTBOX_MAX_BYTES the connection is
// overflowed — the offer is dropped, a deterministic close frame (1013, "try again later") is queued
// behind the retained output, and every later offer is dropped. The drain then delivers what was
// retained, writes the close frame, and runPtySocket's ensuring detaches the connection. The PTY
// process and every other subscriber keep their own outbox and are unaffected.
// The bound is 4x the 2 MiB replay retention cap in @opencode/core/pty, so a full replay plus its
// meta frame and a live burst always fit: clients that keep up never see the bound.
export const PTY_OUTBOX_MAX_BYTES = 8 * 1024 * 1024
export const PTY_OUTBOX_OVERFLOW_CLOSE_CODE = 1013
// After an overflow the close frame only detaches the connection if the drain can deliver it. A
// writer stalled past this deadline may never accept it, so runPtySocket also races the overflow
// signal against this deadline and detaches without delivery when it expires. The deadline starts
// at overflow, never before: connections that never overflow are never cut off by it.
export const PTY_OUTBOX_OVERFLOW_DETACH_AFTER_MS = 30_000
export const PTY_OUTBOX_OVERFLOW_REASON = "pty output overflow: client too slow"

const encoder = new TextEncoder()

// Retained size of one outbound frame. Close frames are control, not output, and count as zero.
export const outboundBytes = (chunk: Outbound): number =>
  chunk instanceof Socket.CloseEvent ? 0 : typeof chunk === "string" ? encoder.encode(chunk).length : chunk.byteLength

export interface PtyOutbox {
  // The dequeue side handed to runPtySocket.
  readonly queue: Queue.Dequeue<Outbound>
  // Synchronous offer for producers that cannot suspend (PTY onData callbacks). Returns false once
  // the connection has overflowed (the chunk was dropped); close frames always queue unless the
  // connection already overflowed, in which case the overflow close is already queued.
  readonly offer: (chunk: Outbound) => boolean
  // Called by the drain (runPtySocket's onDequeued) for each frame it takes, releasing its bytes.
  readonly release: (chunk: Outbound) => void
  readonly queuedBytes: () => number
  readonly overflowed: () => boolean
  // Completes the first time the outbox overflows; never completes otherwise.
  readonly whenOverflowed: Effect.Effect<void>
  // Shuts the queue down: a drain blocked in Queue.take dies, so a connection whose writer has
  // stalled can be force-closed during server shutdown (see trackPtySocket).
  readonly shutdown: Effect.Effect<void>
}

export const makePtyOutbox = (maxBytes: number = PTY_OUTBOX_MAX_BYTES) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Outbound>()
    const overflowSignal = yield* Deferred.make<void>()
    let retained = 0
    let overflow = false
    const offer = (chunk: Outbound): boolean => {
      if (overflow) return false
      if (chunk instanceof Socket.CloseEvent) {
        Queue.offerUnsafe(queue, chunk)
        return true
      }
      const bytes = outboundBytes(chunk)
      if (retained + bytes > maxBytes) {
        overflow = true
        Effect.runSync(Deferred.succeed(overflowSignal, undefined))
        Queue.offerUnsafe(queue, new Socket.CloseEvent(PTY_OUTBOX_OVERFLOW_CLOSE_CODE, PTY_OUTBOX_OVERFLOW_REASON))
        return false
      }
      retained += bytes
      Queue.offerUnsafe(queue, chunk)
      return true
    }
    const release = (chunk: Outbound) => {
      retained = Math.max(0, retained - outboundBytes(chunk))
    }
    const outbox: PtyOutbox = {
      queue,
      offer,
      release,
      queuedBytes: () => retained,
      overflowed: () => overflow,
      whenOverflowed: Deferred.await(overflowSignal),
      shutdown: Queue.shutdown(queue),
    }
    return outbox
  })

// Graceful-shutdown tracking for live PTY connections (#2284). An upgraded WebSocket outlives
// its HTTP request, so the server drain in process.ts cannot see it through request tracking:
// the connect handler registers one handle per connection and unregisters when runPtySocket
// exits. The drain first closes every handle deliberately — the close frame queues behind any
// retained output, the writer delivers it, and runPtySocket's ensuring detaches the PTY
// attachment — then force-closes whatever is still registered after its bounded wait by
// shutting the outboxes down.
export interface PtySocketShutdownHandle {
  readonly close: () => void
  readonly terminate: Effect.Effect<void>
}

const ptySocketShutdownHandles = new Set<PtySocketShutdownHandle>()

export const trackPtySocket = (handle: PtySocketShutdownHandle): (() => void) => {
  ptySocketShutdownHandles.add(handle)
  return () => {
    ptySocketShutdownHandles.delete(handle)
  }
}

export const trackedPtySocketCount = (): number => ptySocketShutdownHandles.size

// Run `effect` with `handle` registered for graceful shutdown, and unregister it when the
// effect exits on ANY path — success, failure, or interruption (#2454). Registration must be
// scoped to the work it covers, never left to a later stage's ensuring: the PTY connect
// handler previously registered before `pty.attach` but untracked only in an ensuring on the
// later runPtySocket call, so an attach failure outside the caught tags (or an interruption
// in between) leaked the handle for the life of the process and every later graceful
// shutdown waited out the full drain bound on a dead outbox.
export const withPtySocketTracked = <A, E, R>(
  handle: PtySocketShutdownHandle,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => trackPtySocket(handle)),
    () => effect,
    (untrack) => Effect.sync(() => untrack()),
  )

export const closeTrackedPtySockets = (): void => {
  for (const handle of [...ptySocketShutdownHandles]) handle.close()
}

export const terminateTrackedPtySockets = (): Effect.Effect<void> =>
  Effect.forEach([...ptySocketShutdownHandles], (handle) => handle.terminate, { discard: true })

// Outbound frames flow through one queue drained by a single writer so replay, live output, and the close
// frame keep their order. Either side closing ends the connection normally, and every exit detaches.
//
// With `keepalive`, its frame is written whenever nothing else was for `interval`. A reverse proxy drops a WebSocket
// that carries nothing for its read timeout (nginx's is 60 seconds by default), so a terminal whose program is quiet,
// such as a watcher, would otherwise be disconnected.
export function runPtySocket<R>(input: {
  readonly socket: Socket.Socket
  readonly outbox: Queue.Dequeue<Outbound>
  readonly onOpen?: Effect.Effect<void, never, R>
  readonly onMessage: (message: string | Uint8Array) => Effect.Effect<void, never, R>
  readonly detach: () => void
  readonly onDequeued?: (chunk: Outbound) => void
  // Completes when the connection's outbox has overflowed (see makePtyOutbox). Once it completes,
  // the connection is detached within overflowDetachAfterMs even if the drain is still blocked
  // delivering the retained output and the overflow close frame.
  readonly onOverflow?: Effect.Effect<void>
  readonly overflowDetachAfterMs?: number
  readonly keepalive?: { readonly frame: string; readonly interval: Duration.Input }
}) {
  const keepalive = input.keepalive
  // The keepalive frame never entered the outbox, so only dequeued chunks release its byte budget.
  const dequeue = Queue.take(input.outbox).pipe(Effect.tap((item) => Effect.sync(() => input.onDequeued?.(item))))
  const take = keepalive
    ? dequeue.pipe(Effect.timeoutOption(keepalive.interval), Effect.map(Option.getOrElse(() => keepalive.frame)))
    : dequeue
  const drain = Effect.gen(function* () {
    const writer = yield* input.socket.writer
    while (true) {
      const item = yield* take
      yield* writer.write(item)
      if (item instanceof Socket.CloseEvent) return
    }
  })
  const read = Effect.gen(function* () {
    const reader = yield* input.socket.reader
    if (input.onOpen) yield* input.onOpen
    while (true) yield* Effect.forEach(yield* reader.pull, input.onMessage, { discard: true })
  })
  const main = Effect.raceFirst(drain, read)
  const bounded = input.onOverflow
    ? Effect.raceFirst(
        main,
        input.onOverflow.pipe(
          Effect.andThen(Effect.sleep(`${input.overflowDetachAfterMs ?? PTY_OUTBOX_OVERFLOW_DETACH_AFTER_MS} millis`)),
        ),
      )
    : main
  return bounded.pipe(
    Effect.ensuring(Effect.sync(input.detach)),
    Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
    Effect.orDie,
  )
}

// A socket borrows its Location for as long as it stays open. Its client reconnects right away when the socket
// closes, so it keeps the idle sweep from evicting the Location (eviction would only boot a fresh one). Any other
// shutdown (reload, VCS init, debug eviction) closes the socket with 1012, which releases the borrow so the
// Location's scope can close, and the client reconnects to the replacement.
export const holdLocation = Effect.fnUntraced(function* (outbox: Queue.Enqueue<Outbound> | Pick<PtyOutbox, "offer">) {
  const lifecycle = yield* LocationLifecycle.Service
  const close = new Socket.CloseEvent(1012, "location shut down")
  yield* lifecycle.retain
  yield* lifecycle.awaitShutdown.pipe(
    Effect.andThen(
      "offer" in outbox ? Effect.sync(() => void outbox.offer(close)) : Queue.offer(outbox, close).pipe(Effect.asVoid),
    ),
    Effect.forkChild,
  )
})
