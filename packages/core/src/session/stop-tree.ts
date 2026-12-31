export * as SessionStopTree from "./stop-tree.js"

import { Effect } from "effect"
import { CodeModeAgents } from "../codemode/agents.js"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
import type { ListCursor } from "../session.js"
import type { SessionSchema } from "./schema.js"

// The session store caps every list page at 200 entries, whatever limit the caller asks for, so a
// single page silently truncates a session with more direct children than that.
const pageSize = 200

// Typed so callers can handle a traversal anomaly as a recoverable stop
// failure instead of an untyped defect (#3302).
export class PaginationError extends Error {
  readonly _tag = "SessionStopTree.PaginationError"
  constructor(
    readonly sessionID: SessionSchema.ID,
    readonly reason: "missing" | "repeated",
    readonly childrenSeen: number,
  ) {
    super(
      `session child pagination did not advance for ${sessionID}: ${reason} cursor after ${childrenSeen} children; refusing a partial stop-tree traversal`,
    )
    this.name = "SessionStopTree.PaginationError"
  }
}

export const make = (sessions: Session.Interface, jobs: Job.Interface) => {
  const cancelPendingInbox = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      const pending = yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => []))
      yield* Effect.forEach(
        pending,
        (item) => sessions.cancelInbox({ sessionID, inboxID: item.id }).pipe(Effect.ignore),
        { discard: true },
      )
    })

  // Every direct child, following the list cursor until a short or empty page proves the end.
  // The list contract always returns a next cursor for a non-empty page (Session.list anchors it
  // on the last row), so a legitimate exactly-pageSize final page still hands back a cursor and
  // the following empty page proves the end. A missing or repeated cursor therefore means a
  // broken list implementation: the walk cannot prove it saw every child, so it fails with a
  // typed PaginationError instead of returning a partial traversal that looks complete —
  // children on the untraversed pages would keep running after a reported stop (#3302).
  const listChildren = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      const children: SessionSchema.Info[] = []
      const seen = new Set<ListCursor>()
      let cursor: ListCursor | undefined
      while (true) {
        const page = yield* sessions.list({ parentID: sessionID, limit: pageSize, cursor }).pipe(Effect.orDie)
        children.push(...page.data)
        if (page.data.length < pageSize) return children
        const next = page.cursor.next
        if (!next || seen.has(next))
          return yield* Effect.fail(new PaginationError(sessionID, next ? "repeated" : "missing", children.length))
        seen.add(next)
        cursor = next
      }
    })

  // Stops and joins everything a worker owns: queued inbox items, background jobs, its active execution, and any
  // descendants. Marks children stopping before cancelling their jobs so no late settlement reports to a parent, and
  // cancels jobs quietly so a notifier that runs after the marks are gone still sends nothing.
  const stopTree = (sessionID: SessionSchema.ID): Effect.Effect<void, PaginationError> =>
    Effect.gen(function* () {
      CodeModeAgents.markStopping(sessionID)
      return yield* Effect.gen(function* () {
        const stoppedChildren = new Set<SessionSchema.ID>()
        while (true) {
          yield* cancelPendingInbox(sessionID)
          const knownChildren = yield* listChildren(sessionID)
          for (const item of knownChildren) CodeModeAgents.markStopping(item.id)
          yield* Effect.gen(function* () {
            yield* jobs.cancelSession(sessionID, { quiet: true })
            yield* sessions.interrupt(sessionID)
            yield* sessions
              .wait(sessionID, { executionOnly: true })
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
            yield* jobs.cancelSession(sessionID, { quiet: true })
            const children = yield* listChildren(sessionID)
            for (const item of children) {
              stoppedChildren.add(item.id)
              yield* stopTree(item.id)
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const item of knownChildren) CodeModeAgents.unmarkStopping(item.id)
              }),
            ),
          )
          const remainingInbox = yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => []))
          const stillActive = (yield* sessions.active).has(sessionID)
          const nextChildren = yield* listChildren(sessionID)
          const hasNewChild = nextChildren.some((item) => !stoppedChildren.has(item.id))
          if (remainingInbox.length === 0 && !stillActive && !hasNewChild) return
        }
      }).pipe(Effect.ensuring(Effect.sync(() => CodeModeAgents.unmarkStopping(sessionID))))
    })

  return { cancelPendingInbox, stopTree }
}
