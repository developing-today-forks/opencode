import { describe, expect, test } from "bun:test"
import {
  normalizeSettingsUrl,
  parseWindowBootstrap,
  windowBootstrapArgument,
  windowBootstrapFromArguments,
} from "./window-bootstrap"

describe("window bootstrap", () => {
  test("round-trips through argv and keeps unknown values absent", () => {
    const bootstrap = { id: "win a/b ü", firstLaunchPending: false, packaged: true }
    expect(windowBootstrapFromArguments(["electron", windowBootstrapArgument(bootstrap)])).toEqual(bootstrap)

    const settings = {
      id: "settings",
      kind: "settings" as const,
      initialUrl: "/settings?tab=appearance",
      firstLaunchPending: false,
      packaged: true,
    }

    expect(windowBootstrapFromArguments(["electron", windowBootstrapArgument(settings)])).toEqual(settings)
    // Absent means "ask over IPC", so a value must not appear on the way through.
    expect(windowBootstrapFromArguments([windowBootstrapArgument({ id: "x" })])).toEqual({ id: "x" })
  })

  test("returns undefined instead of throwing when the argument is missing or malformed", () => {
    // Missing entirely, and present but empty.
    expect(windowBootstrapFromArguments(["electron"])).toBeUndefined()
    expect(windowBootstrapFromArguments(["--opencode-window="])).toBeUndefined()
    // Truncated UTF-8 and bad percent escapes make decodeURIComponent throw.
    expect(windowBootstrapFromArguments(["--opencode-window=%E0%A4%A"])).toBeUndefined()
    expect(windowBootstrapFromArguments(["--opencode-window=%ZZ"])).toBeUndefined()
    // Decodes cleanly but does not parse as JSON.
    expect(windowBootstrapFromArguments(["--opencode-window=%7B"])).toBeUndefined()
  })

  test("parseWindowBootstrap validates an IPC answer the same way", () => {
    expect(parseWindowBootstrap({ id: "win-1", packaged: true })).toEqual({ id: "win-1", packaged: true })
    expect(parseWindowBootstrap(undefined)).toBeUndefined()
    expect(parseWindowBootstrap(null)).toBeUndefined()
    expect(parseWindowBootstrap("win-1")).toBeUndefined()
    expect(parseWindowBootstrap({})).toBeUndefined()
    expect(parseWindowBootstrap({ id: 42 })).toBeUndefined()
  })

  test("returns undefined for valid JSON that is not a window bootstrap", () => {
    const arg = (value: string) => `--opencode-window=${encodeURIComponent(value)}`

    expect(windowBootstrapFromArguments([arg("42")])).toBeUndefined()
    expect(windowBootstrapFromArguments([arg("null")])).toBeUndefined()
    expect(windowBootstrapFromArguments([arg('"win"')])).toBeUndefined()
    expect(windowBootstrapFromArguments([arg("{}")])).toBeUndefined()
    expect(windowBootstrapFromArguments([arg('{"id":42}')])).toBeUndefined()
  })

  test("normalizes settings window URLs to /settings paths", () => {
    expect(normalizeSettingsUrl("/settings")).toBe("/settings")
    expect(normalizeSettingsUrl("/settings?tab=appearance&server=local")).toBe("/settings?tab=appearance&server=local")
    expect(normalizeSettingsUrl("/settings#hash")).toBe("/settings")
    expect(normalizeSettingsUrl("/")).toBe("/settings")
    expect(normalizeSettingsUrl("/server/local/session/abc")).toBe("/settings")
    expect(normalizeSettingsUrl("/settings/extra")).toBe("/settings")
    expect(normalizeSettingsUrl("//evil.com/settings")).toBe("/settings")
    expect(normalizeSettingsUrl("https://evil.com/settings?tab=general")).toBe("/settings")
  })
})
