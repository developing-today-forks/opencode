import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"

const ActivityQuery = Schema.Struct({
  since: Schema.Number.annotate({
    description: "Window start (epoch milliseconds, inclusive) for the activity aggregates.",
  }),
  until: Schema.Number.pipe(Schema.optional).annotate({
    description:
      "Window end (epoch milliseconds, exclusive) for the tool/skill/shell part aggregates. Session and user-turn counts are unbounded above, as in the aggregator's own queries. Defaults to no upper bound.",
  }),
})

const NameCount = Schema.Struct({
  name: Schema.String,
  count: Schema.Number,
})

const Activity = Schema.Struct({
  tools: Schema.Array(NameCount),
  skills: Schema.Array(NameCount),
  fleetShellCommands: Schema.Array(Schema.String),
  sessions: Schema.Struct({
    total: Schema.Number,
    roots: Schema.Number,
    subs: Schema.Number,
  }),
  userTurns: Schema.Number,
})

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const SessionActivityEndpoints = [
  HttpApiEndpoint.get("session.activity", "/api/experimental/session/activity", {
    query: ActivityQuery,
    success: Schema.Struct({ data: Activity }),
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.session.activity",
      summary: "Session and tool activity aggregates for a window",
      description:
        "Session/tool activity aggregates over a time window (#2967): tool-call counts by name, skill-call counts, the raw shell commands that mention fleet, session totals (total/roots/subs), and the user-turn count — computed by the server from its own session_message and session_v2 tables with the same queries the pm-stack aggregator runs today by opening opencode.db directly (developing-today/code#17163). This is the server-owned surface that replaces that direct read. No message content beyond tool names and fleet-mentioning shell command strings is served. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
]
