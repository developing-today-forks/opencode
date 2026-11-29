import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionEvent } from "../src/session-event.js"

// Encoding contract for the fleetCtxID field added to the session event
// contracts in #2844: a present id is retained verbatim, an explicit
// `undefined` is omitted from the encoded payload, and payloads without
// the field remain valid (the field is optional for older producers).

const fleetCtxID = "task-23795"

const created = {
  sessionID: "ses_test",
  projectID: "global",
  location: { directory: "/tmp/project" },
  slug: "test-session",
  version: "0.0.0",
}

const execution = { sessionID: "ses_test" }

const tool = { sessionID: "ses_test", assistantMessageID: "msg_test", id: "tool-1", name: "bash" }

const contracts = [
  ["session.created", SessionEvent.Created.data, created],
  ["session.execution.started", SessionEvent.Execution.Started.data, execution],
  ["session.execution.succeeded", SessionEvent.Execution.Succeeded.data, execution],
  ["session.tool.input.started", SessionEvent.Tool.Input.Started.data, tool],
] as const

describe("session event fleetCtxID encoding", () => {
  for (const [type, data, base] of contracts) {
    test(`${type} retains a present fleetCtxID`, () => {
      const decoded = Schema.decodeUnknownSync(data)({ ...base, fleetCtxID })
      expect(decoded.fleetCtxID).toBe(fleetCtxID)
      expect(Schema.encodeSync(data)(decoded)).toEqual({ ...base, fleetCtxID })
    })

    test(`${type} omits an explicit undefined fleetCtxID`, () => {
      const decoded = Schema.decodeUnknownSync(data)(base)
      const encoded = Schema.encodeSync(data)({ ...decoded, fleetCtxID: undefined })
      expect(encoded).toEqual(base)
      expect("fleetCtxID" in encoded).toBe(false)
    })

    test(`${type} accepts a payload without fleetCtxID`, () => {
      const decoded = Schema.decodeUnknownSync(data)(base)
      expect(decoded.fleetCtxID).toBeUndefined()
      expect(Schema.encodeSync(data)(decoded)).toEqual(base)
    })
  }
})
