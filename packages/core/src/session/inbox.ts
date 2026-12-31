export * as SessionInbox from "./inbox.js"

import { and, asc, eq, inArray, notInArray, or } from "drizzle-orm"
import { absurd, Array, Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import {
  Command,
  CommandPayload,
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Shell,
  ShellPayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
} from "@opencode/schema/session-inbox"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { SessionDoorbell } from "./doorbell.js"
import { NotFoundError } from "./error.js"
import { SessionEvent } from "./event.js"
import { tolerantRequiredTime } from "./info.js"
import { SessionBlob } from "./blob.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStored } from "./stored.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"
import { SessionHistory } from "./history.js"

type DatabaseService = Database.Interface["db"]

export {
  Command,
  CommandPayload,
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Shell,
  ShellPayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
}

/**
 * Which pending input `promote` may consume: "steer" promotes steers only (a step
 * boundary mid-work), while "input" also allows one queued input when no steers are
 * waiting (the idle boundary, where the Session picks up fresh work).
 */
export type Promotable = "input" | "steer"

/**
 * How far past steers a boundary may reach into the queue: "steer" takes steers only, "control"
 * also takes a control at the queue head while queued prompts stay parked, and "input" also takes
 * a queued prompt there.
 */
export type Reach = Promotable | "control"

const decodeUser = Schema.decodeUnknownOption(UserPayload)
const decodeMediaUser = Schema.decodeUnknownOption(MediaUserPayload)
const decodeStoredUser = Schema.decodeUnknownOption(SessionStored.UserPayload)
const encodeStoredUser = Schema.encodeSync(SessionStored.UserPayload)
const decodeSynthetic = Schema.decodeUnknownOption(SyntheticPayload)
const encodeSynthetic = Schema.encodeSync(SyntheticPayload)
const decodeCompaction = Schema.decodeUnknownOption(CompactionPayload)
const encodeCompaction = Schema.encodeSync(CompactionPayload)
const decodeMove = Schema.decodeUnknownOption(MovePayload)
const encodeMove = Schema.encodeSync(MovePayload)
const decodeShell = Schema.decodeUnknownOption(ShellPayload)
const encodeShell = Schema.encodeSync(ShellPayload)
const decodeCommand = Schema.decodeUnknownOption(CommandPayload)
const encodeCommand = Schema.encodeSync(CommandPayload)
type PendingRef = { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID }

export class LifecycleConflict extends Schema.TaggedError<LifecycleConflict>()("SessionInbox.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

function matches<Type extends Item["type"]>(
  stored: Info,
  request: PendingRef & { readonly type: Type },
): stored is Extract<Info, { readonly type: Type }> {
  return stored.sessionID === request.sessionID && stored.type === request.type
}

// A persisted row whose payload or timestamp no longer decodes (schema skew after an
// upgrade, a hand edit) must not die every read of the session's inbox as an untyped
// defect: list-shaped reads skip it with a warning naming the row, point reads treat
// it as absent, and the healthy rows around it stay readable.
const skipCorruptRow = (row: typeof SessionInboxTable.$inferSelect) =>
  Effect.logWarning("session inbox row skipped: stored payload does not decode", {
    inboxID: row.id,
    sessionID: row.session_id,
    type: row.type,
  }).pipe(Effect.as(undefined))

const fromRow = (row: typeof SessionInboxTable.$inferSelect): Effect.Effect<Info | undefined> =>
  Effect.gen(function* () {
    const created = DateTime.make(row.time_created)
    if (Option.isNone(created)) return yield* skipCorruptRow(row)
    const base = { id: row.id, sessionID: row.session_id, time: { created: created.value } }
    if (row.type === "compaction") {
      const payload = decodeCompaction(row.payload)
      if (Option.isNone(payload)) return yield* skipCorruptRow(row)
      return Compaction.make({ ...base, type: "compaction", payload: payload.value, delivery: row.delivery })
    }
    if (row.type === "move") {
      const payload = decodeMove(row.payload)
      if (Option.isNone(payload)) return yield* skipCorruptRow(row)
      return Move.make({ ...base, type: "move", payload: payload.value, delivery: row.delivery })
    }
    if (row.type === "user") {
      const payload = decodeUser(row.payload)
      if (Option.isNone(payload)) return yield* skipCorruptRow(row)
      return User.make({ ...base, type: "user", payload: payload.value, delivery: row.delivery })
    }
    if (row.type === "synthetic") {
      const payload = decodeSynthetic(row.payload)
      if (Option.isNone(payload)) return yield* skipCorruptRow(row)
      return Synthetic.make({ ...base, type: "synthetic", payload: payload.value, delivery: row.delivery })
    }
    if (row.type === "shell") {
      const payload = decodeShell(row.payload)
      if (Option.isNone(payload)) return yield* skipCorruptRow(row)
      return Shell.make({ ...base, type: "shell", payload: payload.value, delivery: row.delivery })
    }
    if (row.type === "command") {
      const payload = decodeCommand(row.payload)
      if (Option.isNone(payload)) return yield* skipCorruptRow(row)
      return Command.make({ ...base, type: "command", payload: payload.value, delivery: row.delivery })
    }
    throw new LifecycleConflict({ id: base.id })
  })

export const find = Effect.fn("SessionInbox.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)
  if (row === undefined) return undefined
  const [hydrated] = yield* SessionBlob.hydrateInbox(db, [row])
  return hydrated ? yield* fromRow(hydrated) : undefined
})

const promotedFromMessage = Effect.fn("SessionInbox.promotedFromMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return undefined
  if (row.session_id !== sessionID || (row.type !== "user" && row.type !== "synthetic"))
    return yield* new LifecycleConflict({ id })
  const [message] = yield* SessionHistory.decodeMessageRows(db, [row]).pipe(Effect.orDie)
  if (!message) return undefined
  // The projected message carries the first admission's delivery (#2244); the
  // retry-supplied delivery is only a fallback for messages projected before
  // that field existed.
  const stored = message.type === "user" || message.type === "synthetic" ? message.delivery : undefined
  const base = { id, sessionID, time: { created: message.time.created }, delivery: stored ?? delivery }
  if (message.type === "user")
    return User.make({
      ...base,
      type: "user",
      payload: UserPayload.make({
        text: message.text,
        files: message.files,
        agents: message.agents,
        skills: message.skills,
        metadata: message.metadata,
      }),
    })
  if (message.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      payload: SyntheticPayload.make({
        text: message.text,
        description: message.description,
        metadata: message.metadata,
      }),
    })
})

export type Interface = Effect.Success<ReturnType<typeof make>>

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionInbox") {}

export const make = Effect.fn("SessionInbox.make")(function* () {
  const database = yield* Database.Service
  const db = database.db
  const bus = yield* Bus.Service
  const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

  const serialized = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(sessionID)(effect)

  const publishMutation = <A, E, R>(input: PendingRef, effect: Effect.Effect<A, E, R>) =>
    serialized(input.sessionID, effect).pipe(
      Effect.asVoid,
      // Bus projectors abort their transaction through the defect channel.
      Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.fail(defect) : Effect.die(defect))),
    )

  /** First admission wins for matching Session and type, without preparing a new payload. */
  const reconcile = Effect.fn("SessionInbox.reconcile")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly type: Type
    readonly delivery: Delivery
  }) {
    const existing =
      (yield* find(db, request.id)) ?? (yield* promotedFromMessage(db, request.sessionID, request.id, request.delivery))
    if (existing === undefined) return undefined
    if (existing.type === "compaction" || !matches(existing, request))
      return yield* new LifecycleConflict({ id: request.id })
    return existing
  })

  /**
   * Admits pending work. `wake` rings the doorbell atomically with the admission; a reconciled
   * duplicate never rings again, so replaying an outbox cannot revive a stopped Session.
   */
  const admit = Effect.fn("SessionInbox.admit")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item & { readonly type: Type }
    readonly wake?: boolean
  }) {
    const existing = yield* reconcile({ ...request, type: request.item.type, delivery: request.item.delivery })
    if (existing !== undefined) return existing
    const admitted = yield* bus
      .publish(
        SessionEvent.InboxEnqueued,
        {
          inboxID: request.id,
          sessionID: request.sessionID,
          item: request.item,
        },
        request.wake ? { commit: () => SessionDoorbell.ring(db, request.sessionID) } : undefined,
      )
      .pipe(
        Effect.map((event) =>
          Info.make({
            id: request.id,
            sessionID: request.sessionID,
            time: { created: tolerantRequiredTime(event.created) },
            ...request.item,
          }),
        ),
        Effect.catchDefect(
          (defect): Effect.Effect<Info, LifecycleConflict | NotFoundError> =>
            defect instanceof NotFoundError
              ? Effect.fail(defect)
              : defect instanceof LifecycleConflict
                ? find(db, request.id).pipe(
                    Effect.flatMap((stored) => (stored === undefined ? Effect.fail(defect) : Effect.succeed(stored))),
                  )
                : Effect.die(defect),
        ),
      )
    if (!matches(admitted, { ...request, type: request.item.type }))
      return yield* new LifecycleConflict({ id: request.id })
    return admitted
  })

  /** Admits a compaction request, coalescing with a pending one. Every accepted request rings the doorbell. */
  const admitCompaction = Effect.fn("SessionInbox.admitCompaction")(function* (input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly delivery: Delivery
    readonly wake?: boolean
  }) {
    const wake = input.wake ?? true
    const coalesced = <A>(item: A) =>
      (wake ? SessionDoorbell.ring(db, input.sessionID) : Effect.void).pipe(Effect.as(item))
    return yield* serialized(
      input.sessionID,
      Effect.gen(function* () {
        const exact = yield* find(db, input.id)
        if (exact) {
          if (exact.type === "compaction" && exact.sessionID === input.sessionID) return yield* coalesced(exact)
          return yield* new LifecycleConflict({ id: input.id })
        }
        if (yield* promotedFromMessage(db, input.sessionID, input.id, input.delivery))
          return yield* new LifecycleConflict({ id: input.id })
        const pending = yield* db
          .select()
          .from(SessionInboxTable)
          .where(and(eq(SessionInboxTable.session_id, input.sessionID), eq(SessionInboxTable.type, "compaction")))
          .orderBy(asc(SessionInboxTable.enqueued_seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        // A corrupt pending row is skipped like every list-shaped read skips it, so a fresh compaction is admitted.
        const item = pending ? yield* fromRow(pending) : undefined
        if (item?.type === "compaction") return yield* coalesced(item)
        if (item) return yield* Effect.die(new Error(`Expected pending compaction ${item.id}`))
        return yield* admit({
          id: input.id,
          sessionID: input.sessionID,
          item: { type: "compaction", payload: {}, delivery: input.delivery },
          wake,
        })
      }),
    )
  })

  const cancel = Effect.fn("SessionInbox.cancel")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxCancelled, {
        sessionID: input.sessionID,
        inboxID: input.id,
      }),
    ),
  )

  const steer = Effect.fn("SessionInbox.steer")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(
        SessionEvent.InboxDeliveryChanged,
        {
          sessionID: input.sessionID,
          inboxID: input.id,
          delivery: "steer",
        },
        { commit: () => SessionDoorbell.ring(db, input.sessionID) },
      ),
    ),
  )

  const queue = Effect.fn("SessionInbox.queue")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxDeliveryChanged, {
        sessionID: input.sessionID,
        inboxID: input.id,
        delivery: "queue",
      }),
    ),
  )

  /**
   * Promotes pending input into visible messages and returns the promoted count,
   * or undefined when the runner must first handle a pending control.
   * Steered compaction takes priority over pending prompts, without crossing a move.
   * Only the "input" scope may fall through to one queued input.
   */
  const promote = Effect.fn("SessionInbox.promote")((sessionID: SessionSchema.ID, scope: Promotable) =>
    serialized(sessionID, promoteUnlocked(db, bus, sessionID, scope)),
  )

  return {
    list: (sessionID: SessionSchema.ID) => list(db, sessionID),
    serialized,
    promote,
    reconcile,
    admit,
    admitCompaction,
    cancel,
    steer,
    queue,
  }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

export const projectAdmitted = Effect.fn("SessionInbox.projectAdmitted")(function* (
  db: DatabaseService,
  request: {
    readonly enqueuedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item
    readonly timeCreated: number
  },
) {
  // Abort the publish transaction with NotFoundError (via defect channel, matching LifecycleConflict)
  // if the Session was removed concurrently, instead of dying on the session_inbox foreign-key constraint.
  const session = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(eq(SessionTable.id, request.sessionID))
    .get()
    .pipe(Effect.orDie)
  if (session === undefined) return yield* Effect.die(new NotFoundError({ sessionID: request.sessionID }))
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, request.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  const payload =
    request.item.type === "user"
      ? encodeStoredUser(yield* SessionBlob.externalizePayload(request.item.payload))
      : request.item.type === "synthetic"
        ? encodeSynthetic(request.item.payload)
        : request.item.type === "compaction"
          ? encodeCompaction(request.item.payload)
          : request.item.type === "shell"
            ? encodeShell(request.item.payload)
            : request.item.type === "command"
              ? encodeCommand(request.item.payload)
              : encodeMove(request.item.payload)
  const stored = yield* db
    .insert(SessionInboxTable)
    .values({
      id: request.id,
      session_id: request.sessionID,
      type: request.item.type,
      payload,
      delivery: request.item.delivery,
      enqueued_seq: request.enqueuedSeq,
      time_created: request.timeCreated,
    })
    .onConflictDoNothing()
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  yield* SessionBlob.recordRefs(
    db,
    { sessionID: request.sessionID, messageID: request.id, seq: request.enqueuedSeq },
    payload,
  )
})

/**
 * Consume one pending row at promotion. The row's content feeds the projected
 * message insert inside the same event transaction; the deleted row is what
 * makes the table pending-only.
 */
export const projectDelivered = Effect.fn("SessionInbox.projectDelivered")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(and(eq(SessionInboxTable.id, input.id), eq(SessionInboxTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  // Preserve the typed lifecycle failure so the projector can log and skip the
  // consumed poison row without raising a fiber defect.
  return yield* delivered(deleted)
})

/** A consumed row with its payload as stored, so user file refs reach the message without their blobs. */
// `delivery` is the first-admission delivery, persisted on the message so a delivered prompt retry can recover it
// after the enqueue history is gone (#2244).
export type Delivered =
  | {
      readonly id: SessionMessage.ID
      readonly type: "user"
      readonly delivery: Delivery
      readonly payload: SessionStored.UserPayload
    }
  | {
      readonly id: SessionMessage.ID
      readonly type: "synthetic"
      readonly delivery: Delivery
      readonly payload: SyntheticPayload
    }
  | { readonly id: SessionMessage.ID; readonly type: "compaction" | "move" | "shell" | "command" }

// The row is already consumed (deleted) when this runs, so a payload that no longer
// decodes cannot be skipped: fail the delivery as a LifecycleConflict, the typed
// conflict shape this module dies with, instead of an untyped SchemaError defect.
const delivered = (row: typeof SessionInboxTable.$inferSelect): Effect.Effect<Delivered, LifecycleConflict> =>
  Effect.gen(function* () {
    if (row.type === "user") {
      const payload = decodeStoredUser(row.payload)
      if (Option.isNone(payload)) return yield* new LifecycleConflict({ id: row.id })
      return { id: row.id, type: "user", delivery: row.delivery, payload: payload.value } satisfies Delivered
    }
    if (row.type === "synthetic") {
      const payload = decodeSynthetic(row.payload)
      if (Option.isNone(payload)) return yield* new LifecycleConflict({ id: row.id })
      return { id: row.id, type: "synthetic", delivery: row.delivery, payload: payload.value } satisfies Delivered
    }
    return { id: row.id, type: row.type } satisfies Delivered
  })

export const projectCancelled = Effect.fn("SessionInbox.projectCancelled")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        or(eq(SessionInboxTable.delivery, "queue"), eq(SessionInboxTable.delivery, "steer")),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  yield* SessionBlob.releaseMessage(db, input.sessionID, input.id)
})

export const projectDeliveryChanged = Effect.fn("SessionInbox.projectDeliveryChanged")(function* (
  db: DatabaseService,
  input: PendingRef & { readonly delivery: Delivery },
) {
  const updated = yield* db
    .update(SessionInboxTable)
    .set({ delivery: input.delivery })
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        eq(SessionInboxTable.delivery, input.delivery === "steer" ? "queue" : "steer"),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

const listRows = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)

export const list = Effect.fn("SessionInbox.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const decoded = yield* Effect.forEach(yield* SessionBlob.hydrateInbox(db, yield* listRows(db, sessionID)), fromRow)
  return decoded.filter((item) => item !== undefined)
})

/**
 * Outcome of the atomic started-claim for a pending command operation.
 * - "marked": the row was pending and unstarted; the caller now owns the
 *   first start and must invoke the definition.
 * - "started": a previous start already claimed the row without settling, so
 *   the outcome is unknown and the definition must NOT run again.
 * - "gone": the row is already consumed; a concurrent starter settled it.
 */
export type StartClaim = "marked" | "started" | "gone"

/**
 * Atomically claims the first start of a pending command operation. The
 * claim is a durable UPDATE on the pending row, so a process that crashes
 * after invoking the definition leaves the claim behind for the next
 * process to find. The claim window between the UPDATE and the definition
 * running is conservatively ambiguous: a crash there surfaces as
 * interrupted/unknown rather than silently re-running.
 */
export const markStarted = Effect.fn("SessionInbox.markStarted")(function* (db: DatabaseService, input: PendingRef) {
  const claimed = yield* db
    .update(SessionInboxTable)
    .set({ started: true })
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        eq(SessionInboxTable.type, "command"),
        eq(SessionInboxTable.started, false),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (claimed) return "marked" as const
  const row = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.id, input.id), eq(SessionInboxTable.session_id, input.sessionID)))
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? ("gone" as const) : ("started" as const)
})

/** Promotable inbox rows across Sessions, oldest first by admission order. */
export const listPromotable = Effect.fn("SessionInbox.listPromotable")(function* (
  db: DatabaseService,
  sessionIDs: ReadonlyArray<SessionSchema.ID>,
) {
  if (sessionIDs.length === 0) return []
  const rows = yield* db
    .select({
      sessionID: SessionInboxTable.session_id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      owed: SessionDoorbell.owed,
    })
    .from(SessionInboxTable)
    .innerJoin(SessionTable, eq(SessionTable.id, SessionInboxTable.session_id))
    .where(
      and(inArray(SessionInboxTable.session_id, sessionIDs), inArray(SessionInboxTable.type, ["user", "synthetic"])),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) => {
    if (row.type !== "user" && row.type !== "synthetic") return []
    if (row.delivery !== "steer" && row.delivery !== "queue") return []
    return [{ sessionID: row.sessionID, type: row.type, delivery: row.delivery, owed: row.owed === 1 }]
  })
})

/** {@link list} for clients that fetch media themselves: files stored in `blob` stay `media:` refs. */
export const listWithRefs = Effect.fn("SessionInbox.listWithRefs")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const kept = yield* SessionBlob.keepInboxRefs(db, yield* listRows(db, sessionID))
  const decoded = yield* Effect.forEach(kept.rows, (row) =>
    Effect.gen(function* () {
      if (row.type !== "user") return yield* fromRow(row)
      const payload = decodeMediaUser(row.payload)
      const created = DateTime.make(row.time_created)
      if (Option.isNone(payload) || Option.isNone(created)) return yield* skipCorruptRow(row)
      return MediaUser.make({
        id: row.id,
        sessionID: row.session_id,
        time: { created: created.value },
        type: "user",
        payload: payload.value.files
          ? { ...payload.value, files: SessionBlob.describe(payload.value.files, kept.meta) }
          : payload.value,
        delivery: row.delivery,
      })
    }),
  )
  return decoded.filter((item) => item !== undefined)
})

export const moveIDs = Effect.fn("SessionInbox.moveIDs")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "move")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
})

export const nextPromotable = Effect.fn("SessionInbox.nextPromotable")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  promotable: Promotable,
) {
  const steer = (yield* pendingSteers(db, sessionID))[0]
  if (steer) return yield* promotion(steer)
  if (promotable !== "input") return undefined
  const queued = yield* firstQueued(db, sessionID)
  return queued ? yield* promotion(queued) : undefined
})
/** A pending prompt, promoted by id. */
export type Prompt = {
  readonly id: SessionMessage.ID
  readonly type: "user" | "synthetic"
  readonly delivery: Delivery
}

/** A pending control the runner handles itself; only a move's payload is read. */
export type Control =
  | { readonly id: SessionMessage.ID; readonly type: "compaction"; readonly delivery: Delivery }
  | {
      readonly id: SessionMessage.ID
      readonly type: "move"
      readonly delivery: Delivery
      readonly payload: MovePayload
    }
  | {
      readonly id: SessionMessage.ID
      readonly type: "shell"
      readonly delivery: Delivery
      readonly payload: ShellPayload
    }
  | {
      readonly id: SessionMessage.ID
      readonly type: "command"
      readonly delivery: Delivery
      readonly payload: CommandPayload
    }

/** An admitted shell or command whose execution has not started yet. */
export type Operation = Extract<Promotion, { readonly type: "shell" | "command" }>

const tryPromotion = (row: typeof SessionInboxTable.$inferSelect): Promotion | undefined => {
  if (row.type === "move") {
    const payload = decodeMove(row.payload)
    return Option.isNone(payload)
      ? undefined
      : { id: row.id, type: "move", delivery: row.delivery, payload: payload.value }
  }
  if (row.type === "shell") {
    const payload = decodeShell(row.payload)
    return Option.isNone(payload)
      ? undefined
      : { id: row.id, type: "shell", delivery: row.delivery, payload: payload.value }
  }
  if (row.type === "command") {
    const payload = decodeCommand(row.payload)
    return Option.isNone(payload)
      ? undefined
      : { id: row.id, type: "command", delivery: row.delivery, payload: payload.value }
  }
  return { id: row.id, type: row.type, delivery: row.delivery }
}

// A point read cannot skip the selected row, so keep decode failures in the
// LifecycleConflict error channel. List-shaped boundary reads skip and log instead.
const promotion = (row: typeof SessionInboxTable.$inferSelect): Effect.Effect<Promotion, LifecycleConflict> => {
  const decoded = tryPromotion(row)
  return decoded ? Effect.succeed(decoded) : Effect.fail(new LifecycleConflict({ id: row.id }))
}

/**
 * Admitted shell/command operations still pending execution, in admission
 * order. Operations are started by their admission; this is the recovery net
 * for one whose start was lost (a crash between admission and start, or a
 * failed start) — execution drains consult it before running the Session.
 */
export const pendingOperations = Effect.fn("SessionInbox.pendingOperations")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const rows = yield* db
    .select()
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        or(eq(SessionInboxTable.type, "shell"), eq(SessionInboxTable.type, "command")),
      ),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
  const decoded = yield* Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      const item = tryPromotion(row)
      if (item === undefined) return yield* skipCorruptRow(row)
      return item
    }),
  )
  return decoded.filter((item): item is Operation => item?.type === "shell" || item?.type === "command")
})

/** What a boundary decides on. */
export type Promotion = Prompt | Control

/**
 * What one boundary does with the pending inbox: handle a control first, promote prompts, or
 * nothing, either because every pending item is parked in the queue or because none is pending.
 */
export type Boundary =
  | { readonly _tag: "Control"; readonly item: Control }
  | { readonly _tag: "Promote"; readonly items: Array.NonEmptyReadonlyArray<Prompt> }
  | { readonly _tag: "Parked" }
  | { readonly _tag: "Empty" }

/**
 * Plans one boundary over the pending items in admission order. Steers go first: a steered
 * compaction ahead of every steered prompt before the first steered move, otherwise the steered
 * prompts up to the first steered control. With no steers, the queue head goes alone, if the
 * reach allows its kind.
 */
export function plan(items: ReadonlyArray<Promotion>, reach: Reach): Boundary {
  // Shells and commands run from their admission, never at a boundary, so they must not hold back the prompts
  // behind them: a command admits its own prompt while its row is still pending.
  const pending = items.filter((item) => kind(item.type) !== "operation")
  const steers = pending.filter((item) => item.delivery === "steer")
  const prompts = Array.takeWhile(steers, isPrompt)
  const control = steers.find(isControl)
  // A move changes the context's Location: never pull compaction across it. Within that boundary,
  // compact before promoting even earlier steers so their text stays verbatim after the checkpoint,
  // not inside its summary.
  if (control && (prompts.length === 0 || control.type === "compaction")) return { _tag: "Control", item: control }
  if (Array.isReadonlyArrayNonEmpty(prompts)) return { _tag: "Promote", items: prompts }
  const queued = pending.find((item) => item.delivery === "queue")
  if (!queued) return { _tag: "Empty" }
  if (isPrompt(queued)) return reach === "input" ? { _tag: "Promote", items: [queued] } : { _tag: "Parked" }
  return reach === "steer" ? { _tag: "Parked" } : { _tag: "Control", item: queued }
}

/** Whether a drain has work at this boundary. */
export const drainable = (boundary: Boundary) => boundary._tag === "Control" || boundary._tag === "Promote"

/** The item this boundary handles first, if any. */
export const head = (boundary: Boundary): Promotion | undefined =>
  boundary._tag === "Control" ? boundary.item : boundary._tag === "Promote" ? boundary.items[0] : undefined

const kind = (type: Promotion["type"]): "prompt" | "control" | "operation" => {
  switch (type) {
    case "user":
    case "synthetic":
      return "prompt"
    case "compaction":
    case "move":
      return "control"
    case "shell":
    case "command":
      return "operation"
    default:
      return absurd(type)
  }
}

const isPrompt = (item: Promotion): item is Prompt => kind(item.type) === "prompt"

const isControl = (item: Promotion): item is Control => kind(item.type) === "control"

/** Reads the pending inbox and plans its next boundary. */
export const boundary = Effect.fn("SessionInbox.boundary")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  reach: Reach,
) {
  return plan(yield* pending(db, sessionID), reach)
})

/** Which pending rows count: "input" means any item in either delivery mode. */
export type Scope = "input" | Delivery

export const has = Effect.fn("SessionInbox.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  scope: Scope,
) {
  const row = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        scope === "input"
          ? or(eq(SessionInboxTable.delivery, "steer"), eq(SessionInboxTable.delivery, "queue"))
          : eq(SessionInboxTable.delivery, scope),
        notInArray(SessionInboxTable.type, ["shell", "command"]),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

const publish = Effect.fn("SessionInbox.publish")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  items: ReadonlyArray<Prompt>,
) {
  yield* Effect.forEach(
    items,
    (item) =>
      bus
        .publish(SessionEvent.InboxDelivered, {
          sessionID,
          inboxID: item.id,
        })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? promotedFromMessage(db, sessionID, item.id, item.delivery).pipe(
                  Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                  Effect.orDie,
                )
              : Effect.die(defect),
          ),
        ),
    { discard: true },
  )
  return items.length
})

const promoteUnlocked = (db: DatabaseService, bus: Bus.Interface, sessionID: SessionSchema.ID, scope: Promotable) =>
  Effect.gen(function* () {
    const next = plan(yield* pending(db, sessionID), scope)
    if (next._tag === "Control") return undefined
    if (next._tag !== "Promote") return 0
    const promoted = yield* publish(db, bus, sessionID, next.items)
    if (next.items[0].delivery === "steer") return promoted
    // Admission does not take the inbox lock: steers admitted while the queued prompt was
    // published join it at this boundary.
    const joined = plan(yield* pending(db, sessionID), "steer")
    return promoted + (joined._tag === "Promote" ? yield* publish(db, bus, sessionID, joined.items) : 0)
  })

/** The service's `promote`, for callers holding the database and bus. */
export const promote = Effect.fn("SessionInbox.promote")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  const inbox = yield* Service
  return yield* inbox.serialized(sessionID, promoteUnlocked(db, bus, sessionID, scope))
})

const pending = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(SessionInboxTable)
      .where(eq(SessionInboxTable.session_id, sessionID))
      .orderBy(asc(SessionInboxTable.enqueued_seq))
      .all()
      .pipe(Effect.orDie)
    const decoded = yield* Effect.forEach(rows, (row) => {
      const item = tryPromotion(row)
      return item === undefined ? skipCorruptRow(row) : Effect.succeed(item)
    })
    return decoded.filter((item): item is Promotion => item !== undefined)
  })

const firstQueued = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        eq(SessionInboxTable.delivery, "queue"),
        notInArray(SessionInboxTable.type, ["shell", "command"]),
      ),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)

const pendingSteers = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.delivery, "steer")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.filter((row) => row.type !== "shell" && row.type !== "command")),
      Effect.map((rows) => {
        // A move changes the context's Location: never pull compaction across it.
        // Within that boundary, compact before promoting even earlier steers so
        // their text stays verbatim after the checkpoint, not inside its summary.
        const control = rows.findIndex((row) => row.type === "compaction" || row.type === "move")
        if (control > 0 && rows[control].type === "compaction") rows.unshift(...rows.splice(control, 1))
        return rows
      }),
    )
