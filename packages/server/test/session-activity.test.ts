import path from "node:path"
import { expect } from "bun:test"
import { Context, Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { SessionActivity } from "@opencode/core/session/activity"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionMessage } from "@opencode/core/session/message"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionID } from "@opencode/schema/session-id"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const projectID = Project.ID.make("prj_activity")
const rootID = SessionID.make("ses_root")
const subID = SessionID.make("ses_sub")
const oldID = SessionID.make("ses_old")

const tool = (name: string, input: Record<string, unknown>) => ({
  type: "tool" as const,
  id: `call_${name}`,
  name,
  state: { status: "completed" as const, input, content: [{ type: "text" as const, text: "ok" }] },
})

const assistant = (created: number, content: unknown[]) => ({
  agent: "build",
  model: { id: "model", providerID: "provider" },
  content,
  time: { created },
})

const user = (created: number) => ({
  agent: "build",
  model: { id: "model", providerID: "provider" },
  content: [{ type: "text" as const, text: "hi" }],
  time: { created },
})

// Seeds the exact rows the pm-stack aggregator's direct opencode.db reads see (code#17163):
// assistant messages carry their tool parts in the message data's content array.
const seed = (db: Database.Interface["db"]) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: projectID, worktree: AbsolutePath.make("/tmp"), sandboxes: [], time_created: 0, time_updated: 0 })
      .run()
    const session = (id: SessionID, parentID: SessionID | undefined, created: number) =>
      db
        .insert(SessionTable)
        .values({
          id,
          project_id: projectID,
          parent_id: parentID,
          directory: AbsolutePath.make("/tmp"),
          slug: id,
          version: "test",
          time_created: created,
        })
        .run()
    yield* session(rootID, undefined, 1500)
    yield* session(subID, rootID, 1600)
    yield* session(oldID, undefined, 500)

    const message = (type: "user" | "assistant", seq: number, created: number, data: unknown) =>
      db
        .insert(SessionMessageTable)
        .values({
          id: SessionMessage.ID.create(),
          session_id: rootID,
          type,
          seq,
          time_created: created,
          // The seed writes the aggregator's raw row shapes; nothing in this test decodes them
          // back through the message schema, so the JSON is stored as-is.
          data: data as (typeof SessionMessageTable.$inferInsert)["data"],
        })
        .run()
    yield* message("user", 1, 1500, user(1500))
    yield* message("user", 2, 900, user(900))
    yield* message("assistant", 3, 1500, assistant(1500, [
      tool("read", {}),
      tool("read", {}),
      tool("skill", { id: "diagnosing-bugs" }),
      tool("shell", { command: "fleet queue dispatch --dispatch" }),
      { type: "text", text: "hi" },
    ]))
    yield* message("assistant", 4, 1700, assistant(1700, [
      tool("skill", { name: "fallback-skill" }),
      tool("shell", { command: "ls -la" }),
      tool("shell", { command: "echo fleet status" }),
    ]))
    yield* message("assistant", 5, 2500, assistant(2500, [tool("read", {})]))
  })

it.live("serves session activity aggregates over HTTP in parity with the core query (#2967)", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-session-activity-")))
    const server = yield* serveRoutes(
      {
        app: { version: "test-version" },
        database: { path: path.join(tmp.path, "opencode.db") },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      [Global.node.replace(tempGlobalLayer)],
    )
    const db = Context.get(server.context, Database.Service).db
    yield* seed(db)

    const get = (route: string) =>
      Effect.promise(() => server.fetch(`http://opencode.local${route}`)).pipe(
        Effect.flatMap((response) =>
          Effect.promise(async () => ({ status: response.status, text: await response.text() })),
        ),
      )

    const response = yield* get("/api/experimental/session/activity?since=1000&until=2000")
    expect(response.status).toBe(200)
    const body = JSON.parse(response.text) as unknown
    // Parity oracle: the wire answer is exactly the core query's answer for the same tables.
    expect(body).toEqual({ data: yield* SessionActivity.activity(db, { since: 1000, until: 2000 }) })
    // Hand-computed oracle from the seeded rows (the aggregator's own semantics):
    // window [1000, 2000) drops msg_a3's read and msg_u2; sessions/turns count from `since` only.
    expect(body).toEqual({
      data: {
        tools: [
          { name: "read", count: 2 },
          { name: "shell", count: 2 },
          { name: "skill", count: 2 },
        ],
        skills: [
          { name: "diagnosing-bugs", count: 1 },
          { name: "fallback-skill", count: 1 },
        ],
        fleetShellCommands: ["fleet queue dispatch --dispatch", "echo fleet status"],
        sessions: { total: 2, roots: 1, subs: 1 },
        userTurns: 1,
      },
    })

    const unbounded = yield* get("/api/experimental/session/activity?since=1000")
    expect(unbounded.status).toBe(200)
    const unboundedBody = JSON.parse(unbounded.text) as { data: { tools: { name: string; count: number }[] } }
    expect(unboundedBody.data.tools).toContainEqual({ name: "read", count: 3 })

    const missing = yield* get("/api/experimental/session/activity")
    expect(missing.status).toBe(400)
  }),
)
