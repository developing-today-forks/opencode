export * as EventFeed from "./event-feed"

import { Bus } from "@opencode/core/bus"
import { Event } from "@opencode/schema/event"
import { isOpenCodeEvent, type OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Cause, Context, Effect, Exit, Layer, Queue, Schema, Scope, Stream } from "effect"

export const SubscriberCapacity = 4_096
/** Frames kept for Last-Event-ID replay. Zero keeps none, so every reconnect resyncs. */
export const ReplayCapacity = 1_024
/** Approximate memory bound for retained frames, counted in UTF-16 code units. */
export const ReplayBytes = 4 * 1024 * 1024

export class SubscriberOverflowError extends Schema.TaggedError<SubscriberOverflowError>()(
  "EventFeed.SubscriberOverflow",
  { capacity: Schema.Int },
) {}

export class EncodingError extends Schema.TaggedError<EncodingError>()("EventFeed.EncodingError", {
  eventID: Event.ID,
  eventType: Schema.String,
  cause: Schema.Defect(),
}) {}

export type Error = SubscriberOverflowError | EncodingError

export interface Interface {
  /** Opens a stream of encoded events, with the random ID that addresses it, e.g. to subscribe it to more events. */
  readonly subscribe: (
    types?: ReadonlyArray<string>,
    lastEventID?: string,
  ) => Effect.Effect<{ readonly id: string; readonly events: Stream.Stream<string, Error> }, never, Scope.Scope>
}

/**
 * Adds events from outside the bus. `open` runs once for each stream, with its ID and a `send` that reaches that
 * stream, whatever its `types`, until the stream closes along with the scope `open` gets.
 */
export interface Extension {
  readonly open: (
    stream: string,
    send: (event: OpenCodeEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/server/EventFeed") {}

/**
 * Wire form of an SSE id is `<instance>:<sequence>`. The instance is random per feed, so a restarted
 * process never matches an old cursor, and the sequence is monotonic within that instance.
 */
export function frame(event: OpenCodeEvent, id?: string) {
  return `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(event)}\n\n`
}

type Retained = { readonly seq: number; readonly type: string; readonly frame: string }

export const make = Effect.fn("EventFeed.make")(function* (
  observe: (subscriber: Bus.Subscriber) => Effect.Effect<Bus.Unsubscribe>,
  options?: {
    readonly capacity?: number
    readonly encode?: (event: OpenCodeEvent, id?: string) => string
    readonly replayFrames?: number
    readonly replayBytes?: number
    readonly extensions?: ReadonlyArray<Extension>
  },
) {
  const capacity = options?.capacity ?? SubscriberCapacity
  const render = options?.encode ?? frame
  const replayFrames = options?.replayFrames ?? ReplayCapacity
  const replayBytes = options?.replayBytes ?? ReplayBytes
  const instance = crypto.randomUUID()
  const subscribers = new Map<Queue.Queue<string, Error>, ReadonlySet<string> | undefined>()
  // Contiguous by sequence: a cursor can be replayed only if no frame after it has been evicted.
  const retained: Retained[] = []
  let retainedBytes = 0
  let sequence = 0

  const idOf = (seq: number) => `${instance}:${seq}`

  const retain = (entry: Retained) => {
    // A frame too large to keep must drop the whole window; keeping its neighbours would hide the gap.
    if (entry.frame.length > replayBytes) {
      retained.splice(0)
      retainedBytes = 0
      return
    }
    retained.push(entry)
    retainedBytes += entry.frame.length
    while (retained.length > replayFrames || retainedBytes > replayBytes) {
      const evicted = retained.shift()
      if (evicted) retainedBytes -= evicted.frame.length
    }
  }

  const cursorOf = (lastEventID: string) => {
    if (!lastEventID.startsWith(`${instance}:`)) return undefined
    const digits = lastEventID.slice(instance.length + 1)
    if (!/^\d+$/.test(digits)) return undefined
    const cursor = Number(digits)
    return Number.isSafeInteger(cursor) ? cursor : undefined
  }

  // Undefined means the cursor cannot be honoured: foreign instance, malformed, from the future, or
  // evicted. The frame just before the window still counts, because nothing after it is missing.
  const replayAfter = (lastEventID: string, types: ReadonlySet<string> | undefined) => {
    const cursor = cursorOf(lastEventID)
    const oldest = retained[0]?.seq ?? sequence + 1
    if (cursor === undefined || cursor < oldest - 1 || cursor > sequence) return undefined
    return retained
      .filter((entry) => entry.seq > cursor && (!types || types.has(entry.type)))
      .map((entry) => entry.frame)
  }

  const resync = () => frame({ id: Event.ID.create(), type: "server.resync", data: {} } as const, idOf(sequence))

  const fail = (error: Error) =>
    Effect.sync(() => {
      const current = Array.from(subscribers.keys())
      subscribers.clear()
      for (const subscriber of current) Queue.failCauseUnsafe(subscriber, Cause.fail(error))
    })

  // An encoding failure consumes its sequence and clears replay so a reconnect cannot hide the lost event.
  const invalidate = (lost: number) =>
    Effect.sync(() => {
      sequence = lost
      retained.splice(0)
      retainedBytes = 0
    })

  const offer = (subscriber: Queue.Queue<string, Error>, encoded: string) => {
    if (Queue.offerUnsafe(subscriber, encoded)) return
    subscribers.delete(subscriber)
    Queue.failCauseUnsafe(subscriber, Cause.fail(new SubscriberOverflowError({ capacity })))
  }

  const publish = Effect.fnUntraced(function* (event: Event.Payload) {
    if (!isOpenCodeEvent(event)) return
    // Encoding happens with or without subscribers so the replay window stays current.
    const seq = sequence + 1
    const id = idOf(seq)
    const encoded = yield* Effect.try({
      try: () => render(event, id),
      catch: (cause) => new EncodingError({ eventID: event.id, eventType: event.type, cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("Failed to encode public event", {
          eventID: error.eventID,
          eventType: error.eventType,
          cause: error.cause,
        }).pipe(Effect.andThen(fail(error)), Effect.andThen(invalidate(seq)), Effect.as(undefined)),
      ),
    )
    if (encoded === undefined) return
    sequence = seq
    retain({ seq, type: event.type, frame: encoded })
    for (const [subscriber, types] of subscribers) {
      if (types && !types.has(event.type)) continue
      offer(subscriber, encoded)
    }
  })

  const unsubscribe = yield* observe(publish)
  yield* Effect.addFinalizer(() => unsubscribe)

  return Service.of({
    subscribe: (types, lastEventID) =>
      Effect.gen(function* () {
        const filter = types?.length ? new Set(types) : undefined
        const queue = yield* Effect.acquireRelease(
          // Replay and registration are synchronous: each publish is either replayed or live, never both.
          // Reconnecting consumers need room for a full replay in addition to their live lag capacity.
          Queue.dropping<string, Error>(lastEventID ? capacity + replayFrames + 1 : capacity).pipe(
            Effect.tap((queue) =>
              Effect.sync(() => {
                const replay = lastEventID ? (replayAfter(lastEventID, filter) ?? [resync()]) : []
                for (const item of replay) Queue.offerUnsafe(queue, item)
                subscribers.set(queue, filter)
              }),
            ),
          ),
          (queue) =>
            Effect.sync(() => subscribers.delete(queue)).pipe(Effect.andThen(Queue.shutdown(queue)), Effect.asVoid),
        )
        const id = crypto.randomUUID()
        // An extension never fails the stream: an event it cannot encode is dropped, and a failed `open` only loses
        // that extension's events for this stream.
        const send = (event: OpenCodeEvent) =>
          Effect.suspend(() => {
            if (!subscribers.has(queue)) return Effect.void
            return Effect.try(() => render(event)).pipe(
              Effect.flatMap((encoded) => Effect.sync(() => offer(queue, encoded))),
              Effect.catchCause((cause) =>
                Effect.logError("Failed to encode extension event", { type: event.type, cause }),
              ),
            )
          })
        const scope = yield* Scope.Scope
        yield* Effect.forEach(
          options?.extensions ?? [],
          (extension) =>
            Effect.gen(function* () {
              const child = yield* Scope.fork(scope)
              yield* extension.open(id, send).pipe(
                Scope.provide(child),
                Effect.catchCause((cause) =>
                  Effect.logError("Event stream extension failed", { cause }).pipe(
                    Effect.andThen(Scope.close(child, Exit.void)),
                  ),
                ),
              )
            }),
          { discard: true },
        )
        return { id, events: Stream.fromQueue(queue) }
      }),
  })
})

export const layer = <R>(...extensions: ReadonlyArray<Effect.Effect<Extension, never, R>>) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* make(bus.listen, { extensions: yield* Effect.all(extensions) })
    }),
  )
