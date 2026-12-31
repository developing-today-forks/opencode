import { describe, expect, test } from "bun:test"
import { ClientError } from "@opencode/client/effect"
import { Cause, Effect, Exit } from "effect"
import { ACPClient } from "../../src/acp/client"
import { ACPError } from "../../src/acp/error"
import { delivered, rpcError, startSession, textDelta, type Wire } from "./wire-fixture"

describe("acp errors", () => {
  test("wraps unknown defects without leaking raw details", () => {
    const requestError = ACPError.toRequestError(
      ACPError.fromUnknown(new Error("stack has sk-ant-secret and oauth refresh token")),
    )
    const serialized = JSON.stringify(requestError.toErrorResponse())

    expect(requestError.code).toBe(-32603)
    expect(requestError.message).toBe("Internal error: Internal service failure")
    expect(serialized).not.toContain("sk-ant-secret")
    expect(serialized).not.toContain("oauth refresh token")
    expect(serialized).not.toContain("stack")
  })

  test("classifies a generated-client failure by kind without leaking its cause", async () => {
    const exit = await Effect.runPromiseExit(
      ACPClient.classify(new ClientError({ cause: new TypeError("response body has sk-ant-secret") })),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit)) throw new Error("expected classify to fail")
    const failure = Cause.findErrorOption(exit.cause)
    expect(failure._tag).toBe("Some")
    if (failure._tag !== "Some") throw new Error("expected a typed failure")
    const requestError = ACPError.toRequestError(failure.value)
    expect(requestError.code).toBe(-32603)
    expect(requestError.data).toEqual({
      service: "client",
      errorName: "ClientError",
      kind: "TypeError",
    })
    expect(JSON.stringify(requestError.toErrorResponse())).not.toContain("sk-ant-secret")
  })
})

describe("acp error boundary over the wire", () => {
  test.each<[string, (acp: Wire) => void, string[]]>([
    // This fork's client reconnects an event stream that ends unexpectedly (#2321), so a clean end
    // behaves like a dropped connection once the server stops.
    [
      "ends",
      (acp) => acp.server.closeEvents(),
      ["ACP catalog event stream failed", "ACP goal event stream failed", "ACP selection event stream failed"],
    ],
    [
      "drops its connection",
      (acp) => acp.server.dropEvents(),
      ["ACP catalog event stream failed", "ACP goal event stream failed", "ACP selection event stream failed"],
    ],
  ])(
    "reports an unavailable server when the event stream %s mid-turn and once the server stops",
    async (_, lose, logs) => {
      await using acp = await startSession({
        onPrompt: ({ sessionID, id }) => [delivered(sessionID, id), textDelta(sessionID, "msg_held", "working")],
      })
      const unavailable = {
        code: -32603,
        message: "Internal error: OpenCode server is unavailable",
        data: { errorName: "ServerUnavailable" },
      }

      const prompt = acp.prompt(acp.sessionId, "hold")
      await acp.waitForUpdate((item) => item.update.sessionUpdate === "agent_message_chunk")
      await acp.request("session/set_mode", { sessionId: acp.sessionId, modeId: "build" })
      lose(acp)

      expect(await rpcError(prompt)).toEqual(unavailable)
      await acp.server.stop()
      expect(await rpcError(acp.request("session/list", {}))).toEqual(unavailable)
      expect(acp.logs.map((log) => String(log.message)).toSorted()).toEqual(logs)
    },
  )
})
