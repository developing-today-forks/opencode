import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Job } from "@opencode/core/job"
import type { ListCursor, Session } from "@opencode/core/session"
import type { SessionSchema } from "@opencode/core/session/schema"
import { SessionStopTree } from "@opencode/core/session/stop-tree"

const id = (value: string) => value as SessionSchema.ID

// Mirrors the session store's page cap: a page never holds more than 200 entries, whatever limit
// the caller requests, and the next cursor is the offset of the following page.
function fakeSessions(children: Map<string, SessionSchema.ID[]>, interrupted: SessionSchema.ID[]) {
  const list: Session.Interface["list"] = (input = {}) =>
    Effect.sync(() => {
      const all = children.get(input.parentID ?? "") ?? []
      const offset = input.cursor ? Number.parseInt(input.cursor as unknown as string, 10) : 0
      const limit = Math.min(input.limit ?? 200, 200)
      const data = all.slice(offset, offset + limit).map((childID) => ({ id: childID }) as SessionSchema.Info)
      const next = offset + data.length
      return {
        data,
        cursor: {
          next: data.length > 0 ? (String(next) as unknown as ListCursor) : undefined,
        },
      }
    })

  return {
    list,
    inbox: () => Effect.succeed([]),
    cancelInbox: () => Effect.void,
    interrupt: (sessionID: SessionSchema.ID) =>
      Effect.sync(() => {
        interrupted.push(sessionID)
      }),
    wait: () => Effect.void,
    active: Effect.succeed(new Set<SessionSchema.ID>()),
  } as unknown as Session.Interface
}

const fakeJobs = {
  cancelSession: () => Effect.succeed([]),
} as unknown as Job.Interface

// A broken list implementation whose pages are always full (200 entries) and whose next cursor
// is produced by `next(call)`: the traversal can never prove it reached the end of the children.
function fullPageSessions(next: (call: number) => string | undefined, interrupted: SessionSchema.ID[]) {
  let calls = 0
  const list: Session.Interface["list"] = () =>
    Effect.sync(() => {
      calls++
      return {
        data: Array.from({ length: 200 }, (_, index) => ({ id: id(`child-${calls}-${index}`) }) as SessionSchema.Info),
        cursor: { next: next(calls) as unknown as ListCursor | undefined },
      }
    })

  return {
    list,
    inbox: () => Effect.succeed([]),
    cancelInbox: () => Effect.void,
    interrupt: (sessionID: SessionSchema.ID) =>
      Effect.sync(() => {
        interrupted.push(sessionID)
      }),
    wait: () => Effect.void,
    active: Effect.succeed(new Set<SessionSchema.ID>()),
  } as unknown as Session.Interface
}

describe("SessionStopTree", () => {
  test("stops children beyond the first list page", async () => {
    const parent = id("parent")
    const childIDs = Array.from({ length: 250 }, (_, index) => id(`child-${index}`))
    const interrupted: SessionSchema.ID[] = []

    await Effect.runPromise(
      SessionStopTree.make(fakeSessions(new Map([[parent, childIDs]]), interrupted), fakeJobs).stopTree(parent),
    )

    expect(interrupted).toContain(parent)
    expect(interrupted.filter((entry) => entry !== parent)).toEqual(childIDs)
  })

  test("stops every child when the count is an exact page multiple", async () => {
    const parent = id("parent")
    const childIDs = Array.from({ length: 400 }, (_, index) => id(`child-${index}`))
    const interrupted: SessionSchema.ID[] = []

    await Effect.runPromise(
      SessionStopTree.make(fakeSessions(new Map([[parent, childIDs]]), interrupted), fakeJobs).stopTree(parent),
    )

    expect(interrupted.filter((entry) => entry !== parent)).toEqual(childIDs)
  })

  test("stops every child when the final page is exactly pageSize (#3302)", async () => {
    const parent = id("parent")
    const childIDs = Array.from({ length: 200 }, (_, index) => id(`child-${index}`))
    const interrupted: SessionSchema.ID[] = []

    await Effect.runPromise(
      SessionStopTree.make(fakeSessions(new Map([[parent, childIDs]]), interrupted), fakeJobs).stopTree(parent),
    )

    expect(interrupted.filter((entry) => entry !== parent)).toEqual(childIDs)
  })

  test("surfaces a missing cursor on a full page as a typed error, not partial children", async () => {
    const parent = id("parent")
    const interrupted: SessionSchema.ID[] = []

    await expect(
      Effect.runPromise(
        SessionStopTree.make(fullPageSessions(() => undefined, interrupted), fakeJobs).stopTree(parent),
      ),
    ).rejects.toThrow("did not advance")
    const exit = await Effect.runPromiseExit(
      SessionStopTree.make(fullPageSessions(() => undefined, []), fakeJobs).stopTree(parent),
    )
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const failure = exit.cause._tag === "Fail" ? exit.cause.error : undefined
      expect(failure).toBeInstanceOf(SessionStopTree.PaginationError)
      expect((failure as InstanceType<typeof SessionStopTree.PaginationError>).reason).toBe("missing")
    }
    // The incomplete traversal is not treated as a completed stop.
    expect(interrupted).toEqual([])
  })

  test("surfaces a repeated cursor instead of returning partial children", async () => {
    const parent = id("parent")
    const interrupted: SessionSchema.ID[] = []

    await expect(
      Effect.runPromise(
        SessionStopTree.make(
          fullPageSessions(() => "200", interrupted),
          fakeJobs,
        ).stopTree(parent),
      ),
    ).rejects.toThrow("did not advance")
    expect(interrupted).toEqual([])
  })
})
