import { Space } from "@opencode/schema/space"
import { Event } from "@opencode/schema/event"
import { EventManifest } from "@opencode/schema/event-manifest"
import { Location } from "@opencode/schema/location"
import type { Definition } from "@opencode/schema/event"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"

const fields = {
  id: Event.ID,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  location: Schema.optional(Location.PublicRef),
}

const rpcEvent = Schema.Struct({
  id: Event.ID,
  created: Schema.Finite,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  type: Schema.TemplateLiteral(["rpc.", Schema.String]),
  location: Location.PublicRef,
  data: Schema.Record(Schema.String, Schema.Unknown),
}).annotate({ identifier: "V2Event.rpc" })

const schema = <const Definitions extends ReadonlyArray<Definition>>(definitions: Definitions) =>
  Schema.Union([
    ...definitions,
    // Sent only by the event feed to streams subscribed to their space, never on the bus, so plugins do not see them.
    ...Space.Event.Definitions,
    rpcEvent,
    ...(definitions.some((definition) => definition.type === "server.connected")
      ? []
      : [
          Schema.Struct({
            ...fields,
            type: Schema.Literal("server.connected"),
            data: Schema.Struct({
              // Optional for clients and fixtures that predate it; the server always sends it.
              stream: Schema.optional(Schema.String).annotate({
                description: "This stream's random ID, which addresses it, e.g. in experimental.space.subscribe.",
              }),
            }),
          }).annotate({ identifier: "V2Event.server.connected" }),
        ]),
    // Sent in place of a replay when Last-Event-ID cannot be honoured. Clients refetch their state.
    Schema.Struct({
      ...fields,
      type: Schema.Literal("server.resync"),
      data: Schema.Struct({}),
    }).annotate({ identifier: "V2Event.server.resync" }),
  ]).annotate({ identifier: "V2Event" })

const query = <const Definitions extends ReadonlyArray<Definition>>(definitions: Definitions) =>
  Schema.Struct({
    types: Schema.optional(
      Schema.ArrayEnsure(
        Schema.Union([
          Schema.Literals(
            definitions.map((definition) => definition.type) as ReadonlyArray<Definitions[number]["type"]>,
          ),
          rpcEvent.fields.type,
        ]),
      ),
    ).annotate({
      description:
        "Only send events of these types, plus the initial server.connected event. When omitted, all events are sent.",
    }),
  }).annotate({ identifier: "EventSubscribeQuery" })

const make = <const Definitions extends ReadonlyArray<Definition>>(definitions: Definitions) => {
  const EventSchema = schema(definitions)
  return {
    schema: EventSchema,
    group: HttpApiGroup.make("server.event")
      .add(
        HttpApiEndpoint.get("event.subscribe", "/api/event", {
          headers: Schema.Struct({ "last-event-id": Schema.optional(Schema.String) }),
          query: query(definitions),
          success: HttpApiSchema.StreamSse({ data: EventSchema }),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "event.subscribe",
            summary: "Subscribe to events",
            description:
              "Subscribe to native events and plugin RPC events across all server locations. Each frame carries an SSE id of the form `<instance>:<sequence>`. Reconnect with Last-Event-ID to receive the events after that id from the server's bounded in-process buffer. When the id belongs to another server process or has aged out of the buffer, the stream sends one server.resync event instead, and the client should refetch its state. Otherwise events are volatile: a slow consumer overflows and fails the stream.",
          }),
        ),
      )
      .annotateMerge(OpenApi.annotations({ title: "event", description: "Experimental event stream routes." })),
  }
}

export const makeEventGroup = <const Definitions extends ReadonlyArray<Definition>>(definitions: Definitions) =>
  make(definitions).group

const event = make(EventManifest.ServerDefinitions)
export const EventGroup = event.group
export const OpenCodeEvent = event.schema
export type OpenCodeEvent = typeof OpenCodeEvent.Type
export type OpenCodeEventEncoded = typeof OpenCodeEvent.Encoded
export const isOpenCodeEvent = (event: { readonly type: string }): event is OpenCodeEvent =>
  event.type === "server.connected" ||
  event.type === "server.resync" ||
  EventManifest.isServer(event) ||
  event.type.startsWith("rpc.")
