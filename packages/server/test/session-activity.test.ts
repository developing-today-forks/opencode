import path from "node:path"
import { expect } from "bun:test"
import { Context, Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { SessionActivity } from "@opencode/core/session/activity"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const assistant = (content: unknown[]) => JSON.stringify({ content })

// Seeds the exact rows the pm-stack aggregator's direct opencode.db reads see (code#17163):
// assistant messages carry their tool parts in the message data's content array.
const seed = (db: Database.Interface["db"]) =>
  Effect.gen(function* () {
    yield* db.run(sql`INSERT INTO project (id, worktree, sandboxes, time_created, time_updated, time_active)
      VALUES ('prj_activity', '/tmp', '[]', 0, 0, 0)`)
    const session = (id: string, parent: string | null, created: number) =>
      db.run(sql`INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, version, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        resume_attempts, time_created, time_updated)
        VALUES (${id}, 'prj_activity', ${parent}, ${id}, '/tmp', 'test', 0, 0, 0, 0, 0, 0, 0, ${created}, ${created})`)
    yield* session("ses_root", null, 1500)
    yield* session("ses_sub", "ses_root", 1600)
    yield* session("ses_old", null, 500)

    const message = (id: string, type: string, seq: number, created: number, data: string) =>
      db.run(sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
        VALUES (${id}, 'ses_root', ${type}, ${seq}, ${created}, ${created}, ${data})`)
    yield* message("msg_u1", "user", 1, 1500, "{}")
    yield* message("msg_u2", "user", 2, 900, "{}")
    yield* message(
      "msg_a1",
      "assistant",
      3,
      1500,
      assistant([
        { type: "tool", name: "read", state: { status: "completed", input: {} } },
        { type: "tool", name: "read", state: { status: "completed", input: {} } },
        { type: "tool", name: "skill", state: { status: "completed", input: { id: "diagnosing-bugs" } } },
        { type: "tool", name: "shell", state: { status: "completed", input: { command: "fleet queue dispatch --dispatch" } } },
        { type: "text", text: "hi" },
      ]),
    )
    yield* message(
      "msg_a2",
      "assistant",
      4,
      1700,
      assistant([
        { type: "tool", name: "skill", state: { status: "completed", input: { name: "fallback-skill" } } },
        { type: "tool", name: "shell", state: { status: "completed", input: { command: "ls -la" } } },
        { type: "tool", name: "shell", state: { status: "completed", input: { command: "echo fleet status" } } },
      ]),
    )
    yield* message(
      "msg_a3",
      "assistant",
      5,
      2500,
      assistant([{ type: "tool", name: "read", state: { status: "completed", input: {} } }]),
    )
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
