import { describe, expect, test } from "bun:test"
import { ensureInteractiveToken, INTERACTIVE_TOKEN_HEADER, interactiveOrigin } from "../src/interactive-token"

describe("interactiveOrigin (#3227)", () => {
  test("unset token keeps route-decided user origin", () => {
    expect(interactiveOrigin({}, {})).toBe("user")
    expect(interactiveOrigin({}, { OPENCODE_INTERACTIVE_TOKEN: "" })).toBe("user")
  })

  test("configured token: only the presenting client gets user origin", () => {
    const env = { OPENCODE_INTERACTIVE_TOKEN: "ui-secret-0123456789" }
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "ui-secret-0123456789" }, env)).toBe("user")
    // An agent-reachable call without the token is sandboxed as agent origin.
    expect(interactiveOrigin({}, env)).toBe("agent")
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "wrong" }, env)).toBe("agent")
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "ui-secret-0123456789-0123456789-longer" }, env)).toBe("agent")
  })
})

describe("interactive token canonicalization and launcher helper (#3227)", () => {
  test("header name is case-insensitive and surrounding whitespace is ignored", () => {
    const env = { OPENCODE_INTERACTIVE_TOKEN: " ui-secret-0123456789\n" }
    expect(interactiveOrigin({ "X-OpenCode-Interactive-Token": " ui-secret-0123456789 " }, env)).toBe("user")
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "ui secret" }, env)).toBe("agent")
    // Case-variant duplicates fail closed even when one copy matches (#3227).
    expect(
      interactiveOrigin(
        { [INTERACTIVE_TOKEN_HEADER]: "ui-secret-0123456789", "X-OpenCode-Interactive-Token": "ui-secret-0123456789" },
        env,
      ),
    ).toBe("agent")
  })

  test("non-ASCII configured token fails closed and is refused at launch (#3227)", () => {
    expect(
      interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "t\u00f6ken" }, { OPENCODE_INTERACTIVE_TOKEN: "t\u00f6ken" }),
    ).toBe("agent")
    expect(() => ensureInteractiveToken({}, () => "t\u00f6ken")).toThrow("unpresentable")
  })

  test("short configured token is guessable: fails closed and is refused at launch (#3227)", () => {
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "short" }, { OPENCODE_INTERACTIVE_TOKEN: "short" })).toBe(
      "agent",
    )
    expect(() => ensureInteractiveToken({ OPENCODE_INTERACTIVE_TOKEN: "short" })).toThrow("16")
    expect(() => ensureInteractiveToken({}, () => "short")).toThrow("unpresentable")
  })

  test("whitespace-only configured token fails closed", () => {
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "anything" }, { OPENCODE_INTERACTIVE_TOKEN: "  " })).toBe(
      "agent",
    )
  })

  test("ensureInteractiveToken mints once and preserves a configured token", () => {
    const env: Record<string, string | undefined> = {}
    expect(ensureInteractiveToken(env, () => " minted-token-012345 ")).toBe("minted-token-012345")
    expect(env.OPENCODE_INTERACTIVE_TOKEN).toBe("minted-token-012345")
    expect(ensureInteractiveToken(env, () => "other")).toBe("minted-token-012345")
    expect(ensureInteractiveToken({ OPENCODE_INTERACTIVE_TOKEN: " configured-token-1 " }, () => "other")).toBe("configured-token-1")
    expect(() => ensureInteractiveToken({}, () => " ")).toThrow("empty")
    // Header-unsafe tokens can never be presented: refuse at launch, fail
    // closed at the route, never silently reopen user origin.
    expect(() => ensureInteractiveToken({}, () => "two words")).toThrow("unpresentable")
    expect(() => ensureInteractiveToken({ OPENCODE_INTERACTIVE_TOKEN: "two words" })).toThrow("printable ASCII")
    expect(
      interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: "two words" }, { OPENCODE_INTERACTIVE_TOKEN: "two words" }),
    ).toBe("agent")
  })
})

describe("low-entropy interactive tokens (#3227)", () => {
  test("a long token from few distinct characters is guessable: fails closed, refused at launch", () => {
    for (const token of ["aaaaaaaaaaaaaaaaaaaa", "abababababababababab", "abcabcabcabcabcabcab"]) {
      expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: token }, { OPENCODE_INTERACTIVE_TOKEN: token })).toBe(
        "agent",
      )
      expect(() => ensureInteractiveToken({ OPENCODE_INTERACTIVE_TOKEN: token })).toThrow("varied")
      expect(() => ensureInteractiveToken({}, () => token)).toThrow("unpresentable")
    }
    // Eight distinct characters is enough variety to present.
    const varied = "abcd1234abcd1234"
    expect(interactiveOrigin({ [INTERACTIVE_TOKEN_HEADER]: varied }, { OPENCODE_INTERACTIVE_TOKEN: varied })).toBe(
      "user",
    )
  })
})
