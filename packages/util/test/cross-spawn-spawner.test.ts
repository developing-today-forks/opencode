import { expect, test } from "bun:test"
import { mergeEnvironment } from "../src/cross-spawn-spawner.js"

test("Windows env deletion removes inherited names case-insensitively", () => {
  const inherited = { Path: "inherited", KEEP: "present" }

  expect(mergeEnvironment(inherited, { PATH: undefined }, true, true)).toEqual({ KEEP: "present" })
})

test("non-Windows env deletion removes only the exact inherited key", () => {
  const inherited = { Path: "inherited", PATH: "exact", KEEP: "present" }

  expect(mergeEnvironment(inherited, { PATH: undefined }, true, false)).toEqual({
    Path: "inherited",
    KEEP: "present",
  })
})
