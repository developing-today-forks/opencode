export * as SessionActivity from "./activity.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"

export interface NameCount {
  readonly name: string
  readonly count: number
}

export interface SessionCounts {
  readonly total: number
  readonly roots: number
  readonly subs: number
}

/** Session/tool activity aggregates for one window, in the exact shape the pm-stack aggregator
 * computes today by opening opencode.db directly (developing-today/code#17163). Every query here
 * mirrors the aggregator's own SQL over `session_message` / `session_v2` verbatim, so riding this
 * API instead of the direct read is parity by construction:
 *
 * - `tools` / `skills`: per-name counts of `tool` content parts on assistant messages in
 *   `[since, until)`; skill parts are keyed by `state.input.id`, falling back to `state.input.name`.
 *   Parts with no name are dropped, as the aggregator drops them. Sorted by count descending,
 *   then name ascending (the aggregator sorts its own top-N from the same counts).
 * - `fleetShellCommands`: the raw `state.input.command` of every `shell` tool part in the window
 *   whose command mentions fleet; the aggregator regex-extracts fleet subcommands from these
 *   strings itself, so the strings are served unprocessed.
 * - `sessions` / `userTurns`: counts at or after `since` (no upper bound), matching the
 *   aggregator's session_v2 and user-message queries.
 */
export interface Activity {
  readonly tools: NameCount[]
  readonly skills: NameCount[]
  readonly fleetShellCommands: string[]
  readonly sessions: SessionCounts
  readonly userTurns: number
}

export interface ActivityFilter {
  readonly since: number
  readonly until?: number
}

const byCountThenName = (a: NameCount, b: NameCount) => b.count - a.count || a.name.localeCompare(b.name)

export const activity = (db: Database.Interface["db"], filter: ActivityFilter) =>
  Effect.gen(function* () {
    const until =
      filter.until === undefined ? sql`` : sql` AND sm.time_created < ${filter.until}`
    const toolRows = yield* db.all<{ name: string | null; c: number }>(sql`
      SELECT json_extract(j.value, '$.name') AS name, COUNT(*) AS c
        FROM session_message sm, json_each(sm.data, '$.content') j
       WHERE sm.type = 'assistant' AND sm.time_created >= ${filter.since}${until}
         AND json_extract(j.value, '$.type') = 'tool'
       GROUP BY name`)
    const skillRows = yield* db.all<{ name: string | null; c: number }>(sql`
      SELECT COALESCE(json_extract(j.value, '$.state.input.id'), json_extract(j.value, '$.state.input.name')) AS name, COUNT(*) AS c
        FROM session_message sm, json_each(sm.data, '$.content') j
       WHERE sm.type = 'assistant' AND sm.time_created >= ${filter.since}${until}
         AND json_extract(j.value, '$.type') = 'tool'
         AND json_extract(j.value, '$.name') = 'skill'
       GROUP BY name`)
    const fleetRows = yield* db.all<{ command: string | null }>(sql`
      SELECT json_extract(j.value, '$.state.input.command') AS command
        FROM session_message sm, json_each(sm.data, '$.content') j
       WHERE sm.type = 'assistant' AND sm.time_created >= ${filter.since}${until}
         AND json_extract(j.value, '$.type') = 'tool'
         AND json_extract(j.value, '$.name') = 'shell'
         AND json_extract(j.value, '$.state.input.command') LIKE '%fleet%'`)
    const sessionRows = yield* db.all<{ total: number; roots: number | null; subs: number | null }>(sql`
      SELECT COUNT(*) AS total,
             SUM(parent_id IS NULL) AS roots,
             SUM(parent_id IS NOT NULL) AS subs
        FROM session_v2 WHERE time_created >= ${filter.since}`)
    const turnRows = yield* db.all<{ c: number }>(sql`
      SELECT COUNT(*) AS c FROM session_message WHERE type = 'user' AND time_created >= ${filter.since}`)

    const named = (rows: { name: string | null; c: number }[]): NameCount[] =>
      rows.flatMap((row) => (row.name ? [{ name: row.name, count: row.c }] : [])).sort(byCountThenName)
    const sessionRow = sessionRows[0]
    return {
      tools: named(toolRows),
      skills: named(skillRows),
      fleetShellCommands: fleetRows.flatMap((row) => (row.command ? [row.command] : [])),
      sessions: {
        total: sessionRow?.total ?? 0,
        roots: sessionRow?.roots ?? 0,
        subs: sessionRow?.subs ?? 0,
      },
      userTurns: turnRows[0]?.c ?? 0,
    } satisfies Activity
  })
