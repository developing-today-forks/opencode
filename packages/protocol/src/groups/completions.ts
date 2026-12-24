import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { InvalidRequestError, LocationNotFoundError, ServiceUnavailableError } from "../errors.js"

// OpenAI-compatible completions door for external harnesses (#1146).
// The wire format is the caller's (OpenAI chat completions), so payloads
// and responses stay deliberately unopinionated here: the server handler
// owns translation to and from the internal LLM shapes and answers raw.
// What this group pins is the route surface itself — paths, methods, and
// that server authorization applies like everywhere else.
export const CompletionsGroup = HttpApiGroup.make("server.completions")
  .add(
    HttpApiEndpoint.post("completions.chat", "/v1/chat/completions", {
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: Schema.Unknown,
      error: [InvalidRequestError, ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.chat",
        summary: "Create a chat completion (OpenAI-compatible)",
        description:
          "Run one stateless chat completion for an external harness. The model is a route reference (opencode-route/workhorse or a bare route id) resolved in-process through the server's own route and provider resolution; no session is created or stored. Answers in the OpenAI chat-completions wire format, streamed as SSE when the payload asks for it.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("completions.responses", "/v1/responses", {
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: Schema.Unknown,
      error: [InvalidRequestError, ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.responses",
        summary: "Create a response (OpenAI-compatible)",
        description:
          "The universal door in the Responses dialect: the same models the completions endpoint serves — route references and direct catalog provider/model refs — resolved in-process through the server's own route and provider resolution; no session is created or stored. Responses are retained in the façade's private item store, so callers chain with previous_response_id (bounded at 64 links, 24h TTL; an expired or unknown id answers 404 response_not_found). Answers in the OpenAI Responses wire format, streamed as typed SSE events when the payload asks for it.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("completions.embeddings", "/v1/embeddings", {
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: Schema.Unknown,
      error: [InvalidRequestError, ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.embeddings",
        summary: "Create embeddings (OpenAI-compatible)",
        description:
          "Embed text with a registered embedding model. The model is a catalog ref (local-embed/snowflake-arctic-embed-m-v2.0, the first registered backend — a local Snowflake Arctic Embed model run by a supervised native ONNX worker that stops after ten idle minutes, configurable with LOCAL_EMBED_IDLE_MS) or a bare embedding model id, resolved in-process against the embedding catalog; each registered model carries its own dimension and supported dimensions values, and an unsupported dimensions request is rejected. Input arrays pass through faithfully (varied lengths, no truncation at this layer). Answers in the OpenAI embeddings wire format; every call records a route_attempt row with session_id NULL like the other doors.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("completions.transcriptions", "/v1/audio/transcriptions", {
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: Schema.Unknown,
      error: [InvalidRequestError, ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.transcriptions",
        summary: "Create a transcription (OpenAI-compatible)",
        description:
          "Transcribe audio with a registered transcription model (design specs/2026-11-08_design_voice-input-stt-facade.md §2). The request is multipart/form-data with OpenAI-compatible fields; the model is a concrete catalog ref (openai/whisper-1, the first registered backend) resolved in-process against the transcription registry, gated by the same provider config as chat. Batch only in phase 1: stream=true fails typed, never fake-streams. Answers in the normalized §2.3 envelope with §2.4 typed errors; every attempt records a route_attempt row with session_id NULL like the other doors. The payload schema here is nominal — the handler reads the multipart form itself.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("completions.messages", "/v1/messages", {
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: Schema.Unknown,
      error: [InvalidRequestError, ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.messages",
        summary: "Create a message (Anthropic-compatible)",
        description:
          "The universal door in the Anthropic Messages dialect: the same models the other doors serve — route references and direct catalog provider/model refs — resolved in-process through the server's own route and provider resolution; no session is created or stored. Answers in the Anthropic Messages wire format, streamed as typed SSE events (message_start, content_block_*, message_delta, message_stop) when the payload asks for it. Server authorization is the server's own, as on the other doors; no Anthropic-style x-api-key handling is added.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("completions.systemone", "/v1/systemone", {
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: Schema.Unknown,
      error: [InvalidRequestError, ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.systemone",
        summary: "Evaluate a System One decision request (systemone-standard)",
        description:
          "System One façade for the standard {model,state,questions} body. Decision model refs are accepted only when the exact opencode-route/decision* route exists in the loaded route registry; native refs are drawn from the current decision catalog and System One adapters; Clef refs keep the @cf/cloudflare/clef* grammar. Native and Clef requests forward only state and questions, preserving provider request/auth/error behavior and ignoring x-fields. Configured decision routes validate known x-fields before dispatch and ignore unknown x-fields. x-envelope: full echoes only recognized validated decision fields other than x-envelope and x-decision-id. Every successful response uses {model,answers,usage?}; decision identity is returned in x-opencode-decision-id, x-opencode-decision-leg, and x-opencode-decision-pool headers. Clef keeps its upstream request/auth/status/error behavior; its success body is normalized to the standard response. No session is created or stored by this façade.",
        // Raw handling owns model-dependent validation. Document the wire contract without
        // applying decision-only x-field validation to native or Clef requests.
        transform: (operation) => ({
          ...operation,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["model", "state", "questions"],
                  properties: {
                    model: {
                      type: "string",
                      description:
                        "A configured opencode-route/decision* ref, a registered native System One ref, or a Clef ref matching @cf/cloudflare/clef*.",
                    },
                    state: {},
                    questions: { type: "object", additionalProperties: { type: "object" } },
                    "x-effort": { type: "string", enum: ["low", "medium", "high"] },
                    "x-lean-order": { type: "array", items: { type: "string" } },
                    "x-tags": { type: "array", items: { type: "string" } },
                    "x-clauses": { type: "array", items: {} },
                    "x-session": { type: "string" },
                    "x-decision-id": { type: "string" },
                    "x-max-tries": { type: "integer", enum: [1, 2] },
                    "x-default": {
                      type: "object",
                      additionalProperties: {
                        oneOf: [
                          {
                            type: "object",
                            required: ["type", "noul"],
                            properties: { type: { const: "noul" }, noul: { type: "integer", enum: [0, 1] } },
                            additionalProperties: false,
                          },
                          {
                            type: "object",
                            required: ["type", "choice"],
                            properties: { type: { const: "choice" }, choice: { type: "string", minLength: 1 } },
                            additionalProperties: false,
                          },
                          {
                            type: "object",
                            required: ["type", "score"],
                            properties: { type: { const: "score" }, score: { type: "integer", minimum: 0 } },
                            additionalProperties: false,
                          },
                        ],
                      },
                    },
                    "x-envelope": { type: "string", enum: ["full"] },
                  },
                  additionalProperties: true,
                },
              },
            },
          },
          responses: {
            ...operation.responses,
            "200": {
              description: "Success",
              headers: {
                "x-opencode-decision-id": {
                  description: "Generated decision identity, present for configured decision routes.",
                  schema: { type: "string" },
                },
                "x-opencode-decision-leg": {
                  description: "Final provider leg selected for a configured decision route.",
                  schema: { type: "string" },
                },
                "x-opencode-decision-pool": {
                  description: "Decision pool used for a configured decision route.",
                  schema: { type: "string" },
                },
              },
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["model", "answers"],
                    properties: {
                      model: { type: "string" },
                      answers: { type: "object", additionalProperties: true },
                      usage: { type: "object", additionalProperties: true },
                    },
                    additionalProperties: true,
                  },
                },
              },
            },
            "400": {
              description: "InvalidRequestError",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["error"],
                    properties: { error: { type: "string" } },
                    additionalProperties: true,
                  },
                },
              },
            },
          },
        }),
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("completions.models", "/v1/models", {
      success: Schema.Unknown,
      error: [ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.models",
        summary: "List completion models (OpenAI-compatible)",
        description:
          "The models the completions door serves, in the OpenAI models-list wire format: one entry per configured model route (derived from the Location's model_routes, #1413), the systemone family's Clef floor, and the registered embedding models.",
      }),
    ),
  )
  .add(
    // The id a caller names is a single path segment here: a bare route
    // id from the models list (workhorse), or a full provider/model ref
    // with its slash URL-encoded (opencode-route%2Fworkhorse,
    // deepseek%2Fdeepseek-chat). The handler URL-decodes the segment.
    HttpApiEndpoint.get("completions.model", "/v1/models/:id", {
      params: { id: Schema.String },
      success: Schema.Unknown,
      error: [ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.model",
        summary: "Get a completion model (OpenAI-compatible)",
        description:
          "The single model the completions door serves under the given id — a route reference (opencode-route/workhorse, or the bare route id from the models list) or a concrete catalog provider/model ref — in the same shape as a models-list entry. Unknown ids answer 404 in the OpenAI error shape.",
      }),
    ),
  )
  .add(
    // The same lookup for callers that send the id's slash raw instead
    // of URL-encoding it: /v1/models/opencode-route/workhorse and
    // /v1/models/deepseek/deepseek-chat. (A wildcard route cannot sit
    // next to the exact /v1/models route in this router, so the raw
    // two-segment form is its own endpoint; both share one handler.)
    HttpApiEndpoint.get("completions.modelRef", "/v1/models/:provider/:model", {
      params: { provider: Schema.String, model: Schema.String },
      success: Schema.Unknown,
      error: [ServiceUnavailableError, LocationNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "completions.modelRef",
        summary: "Get a completion model by provider/model ref (OpenAI-compatible)",
        description:
          "The single model the completions door serves under the given provider/model ref — a route reference (opencode-route/workhorse) or a concrete catalog ref (deepseek/deepseek-chat) — in the same shape as a models-list entry. Unknown ids answer 404 in the OpenAI error shape.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "completions",
      description: "OpenAI-compatible completions routes for external harnesses.",
    }),
  )
