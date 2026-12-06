import { expect, test } from "bun:test"
import { Effect } from "effect"
import { login } from "../src/commands/handlers/auth/login"

const authorizeURL = "https://claude.ai/oauth/authorize?state=hidden-state"
const instructions = "Paste the hosted code#state value to finish sign-in."
const pasted = "one-time-code#hidden-state"

test("auth login claude-code reaches the OAuth helper and persists the callback result", async () => {
  const shown: string[] = []
  let beginCalls = 0
  let callbackInput: string | undefined

  await Effect.runPromise(
    login(
      { target: "claude-code" },
      {
        claudeCode: {
          begin: async () => {
            beginCalls += 1
            return {
              url: authorizeURL,
              instructions,
              callback: async (value) => {
                callbackInput = value
                return { accessToken: "stored-credential", source: "credentials-file" }
              },
            }
          },
          ask: () => Effect.succeed(pasted),
          print: (message) => shown.push(message),
          success: (message) => shown.push(message),
        },
      },
    ),
  )

  expect(beginCalls).toBe(1)
  expect(callbackInput).toBe(pasted)
  expect(shown).toEqual([instructions, authorizeURL, "Connected to Claude Code"])
  expect(shown.join("\n")).not.toContain(pasted)
  expect(shown.join("\n")).not.toContain("stored-credential")
})

test("auth login claude-code reports callback failures without printing the pasted code", async () => {
  const shown: string[] = []
  const error = await Effect.runPromise(
    login(
      { target: "_claude" },
      {
        claudeCode: {
          begin: async () => ({
            url: authorizeURL,
            instructions,
            callback: async () => {
              throw new Error("Claude Code sign-in token exchange failed with HTTP 400.")
            },
          }),
          ask: () => Effect.succeed(pasted),
          print: (message) => shown.push(message),
          success: (message) => shown.push(message),
        },
      },
    ).pipe(Effect.flip),
  )

  expect(error).toBeInstanceOf(Error)
  expect(error.message).toContain("HTTP 400")
  expect(shown.join("\n")).not.toContain(pasted)
})
