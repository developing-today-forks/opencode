export * as SessionOperation from "./operation.js"

import type { Session } from "@opencode/schema/session"
import { Deferred, Effect } from "effect"
import { Bus } from "../bus.js"
import type { Database } from "../database/database.js"
import { SessionCommand } from "./command.js"
import { SessionEvent } from "./event.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionShell } from "./shell.js"

/**
 * Records an admitted operation's outcome in the Session: the shell's own
 * started/ended events carry shell results, while this carries the synthetic
 * notice a completion (or a failure) admits for the model.
 */
export type Notify = (input: {
  text: string
  description?: string
  metadata?: Record<string, unknown>
}) => Effect.Effect<void>

// Operations whose execution this process has already started. Admission is
// serialized per Session and a pending row forks only one starter, but the
// recovery sweep in SessionExecution can race that starter; the claim makes
// the second starter stand down. The claim is released when execution
// settles — by then the row is consumed, and only the durable records (the
// shell's message, the row's absence) speak for the operation.
const claimed = new Map<Session.ID, Map<SessionMessage.ID, { type: string; settled: Deferred.Deferred<void> }>>()

const claim = (sessionID: Session.ID, operation: SessionInbox.Operation) =>
  Effect.sync(() => {
    const operations = claimed.get(sessionID) ?? new Map()
    if (operations.has(operation.id)) return false
    operations.set(operation.id, { type: operation.type, settled: Deferred.makeUnsafe<void>() })
    claimed.set(sessionID, operations)
    return true
  })

const release = (sessionID: Session.ID, id: SessionMessage.ID) =>
  Effect.suspend(() => {
    const operations = claimed.get(sessionID)
    const operation = operations?.get(id)
    operations?.delete(id)
    if (operations?.size === 0) claimed.delete(sessionID)
    return operation ? Deferred.succeed(operation.settled, undefined) : Effect.void
  })

const commands = (sessionID: Session.ID) =>
  [...(claimed.get(sessionID)?.values() ?? [])].filter((operation) => operation.type === "command")

/** Whether an admitted user command is still executing, so the Session may yet receive the work it admits. */
export const commandRunning = (sessionID: Session.ID) => Effect.sync(() => commands(sessionID).length > 0)

export const awaitCommands = (sessionID: Session.ID) =>
  Effect.suspend(() =>
    Effect.forEach(commands(sessionID), (operation) => Deferred.await(operation.settled), { discard: true }),
  )

/**
 * Executes one admitted shell or command operation and consumes its inbox
 * row when execution settles with its terminal record. A failure before the
 * terminal record exists — the start claim failing, the definition erroring
 * outside its typed channels, or a notice failing — leaves the row pending:
 * consuming it then would drop the operation without running it and without
 * a notice. The row therefore reads as pending for exactly the operation's
 * in-flight window plus any unsettled attempt: a duplicate admission while
 * it is pending reconciles onto the same item instead of starting the
 * operation twice, and a row still pending when execution next drains
 * belongs to a start this process lost (a crash between admission and
 * start, a starter that died, or a failed attempt) and is started then.
 *
 * A shell is never run twice for one admission: its started event projects
 * to a message under the admission's own ID, and `started` reports it, so a
 * recovered row whose shell already ran is only consumed. A command claims
 * its first start durably before its definition runs
 * (`SessionInbox.markStarted`): a recovered row without the claim was
 * admitted but never started and runs now, while a recovered row carrying
 * the claim belongs to a start with no durable terminal result and is NOT
 * run again — running it again could repeat its file, external-service, or
 * other side effects. That ambiguous case consumes the row and admits an
 * explicit interrupted notice instead, so the outcome is visible and the
 * command can be retried intentionally.
 */
export const run = Effect.fn("SessionOperation.run")(function* (input: {
  session: Session.Info
  operation: SessionInbox.Operation
  bus: Bus.Interface
  db: Database.Interface["db"]
  notify: Notify
  started: (id: SessionMessage.ID) => Effect.Effect<boolean>
}) {
  const sessionID = input.session.id
  const operation = input.operation
  if (!(yield* claim(sessionID, operation))) return
  // Consuming the row is the operation's terminal record: it is sequenced
  // after the body, not ensured, so a start-claim, definition, or notice
  // failure leaves the row pending for the next drain instead of consuming
  // an operation that never ran and never left a notice. A row the
  // projector already consumed (a duplicate delivery) is not an error.
  const consume = input.bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: operation.id }).pipe(
    Effect.catchDefect((defect) =>
      defect instanceof SessionInbox.LifecycleConflict ? Effect.void : Effect.die(defect),
    ),
    Effect.asVoid,
  )
  yield* Effect.gen(function* () {
    if (operation.type === "shell") {
      if (yield* input.started(operation.id)) return
      yield* SessionShell.execute({
        session: input.session,
        id: operation.id,
        command: operation.payload.command,
        origin: operation.payload.origin,
        bus: input.bus,
        notify: input.notify,
      })
      return
    }
    if (operation.type === "command") {
      const start = yield* SessionInbox.markStarted(input.db, { sessionID, id: operation.id })
      // A concurrent starter settled the row while this start was racing
      // it; its terminal record already speaks for the operation.
      if (start === "gone") return
      // A previous start claimed the row without settling: its outcome is
      // unknown, so surface that explicitly instead of invoking the
      // definition a second time. The notice carries the original input so
      // the command can be retried intentionally.
      if (start === "started") {
        yield* interrupted(input.notify, operation)
        return
      }
    }
    yield* SessionCommand.execute({
      session: input.session,
      command: operation.payload.command,
      text: operation.payload.text,
      files: operation.payload.files,
      agents: operation.payload.agents,
      skills: operation.payload.skills,
      delivery: operation.delivery,
    }).pipe(
      Effect.catchTag("Command.NotFoundError", (error) =>
        failed(input.notify, operation.payload.command, error.message),
      ),
      Effect.catchTag("Command.ExecutionError", (error) =>
        failed(input.notify, operation.payload.command, error.message),
      ),
    )
  }).pipe(Effect.andThen(consume), Effect.ensuring(release(sessionID, operation.id)))
})

const failed = (notify: Notify, command: string, message: string) =>
  notify({
    text: `User command failed:\n/${command}\n\n${message}`,
    description: command,
    metadata: { source: "command", state: "error" },
  })

const interrupted = (notify: Notify, operation: SessionInbox.Operation & { readonly type: "command" }) =>
  notify({
    text: [
      `User command interrupted:\n/${operation.payload.command}`,
      `The command started but its outcome was lost before it finished, so it was NOT run again: running it again could repeat its effects.`,
      `Re-run \`/${operation.payload.command}\` yourself only if that is safe.`,
      `Original input:\n${operation.payload.text}`,
    ].join("\n\n"),
    description: operation.payload.command,
    metadata: { source: "command", state: "interrupted" },
  })
