import { describe, expect, test } from "bun:test"
import { INTERACTIVE_TOKEN_HEADER, interactiveOrigin } from "../src/interactive-token"

describe("interactiveOrigin (#3227)", () => {
  test("unset token keeps route-decided user origin", () => {
    expect(interactiveOrigin({}, {})).toBe("user")
    expect(interactiveOrigin({}, { OPENCODE_INTERACTIVE_TOKEN: "" })).toBe("user")
  })

  test("configured token: only the presenting client gets user origin", () => {
    const env = { OPENCODE_INTERACTIVE_TOKEN: "ui-secret" }
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "ui-secret" }, env)).toBe("user")
    // An agent-reachable call without the token is sandboxed as agent origin.
    expect(interactiveOrigin({}, env)).toBe("agent")
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "wrong" }, env)).toBe("agent")
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "ui-secret-longer" }, env)).toBe("agent")
  })
})
