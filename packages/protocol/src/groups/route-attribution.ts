import { RouteAttempt } from "@opencode/schema/route-attempt"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"

const AttributionQuery = Schema.Struct({
  session: Schema.String.annotate({
    description: "Session ID whose assistant messages are attributed.",
  }),
})

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const RouteAttributionEndpoints = [
  HttpApiEndpoint.get("route.attribution", "/api/experimental/route/attribution", {
    query: AttributionQuery,
    success: Schema.Struct({ data: Schema.Array(RouteAttempt.MessageAttribution) }),
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.route.attribution",
      summary: "Per-message route attribution for a session",
      description:
        "Per-assistant-message model attribution for one session (#2961): which target answered each message, which route selection picked it, and whether it got there only after an earlier attempt in the same message failed over. Computed from the server's own route_attempt and route_decision ledger — the server-owned surface that replaces OpenChamber's direct opencode.db read in message-model-attribution. A message with no attempt rows is absent; no credentials, error bodies, or prompt/response content are served. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
]
