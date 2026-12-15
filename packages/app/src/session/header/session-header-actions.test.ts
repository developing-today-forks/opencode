import { expect, test } from "bun:test"
import { formatSessionCost } from "./session-header-actions"

test("unknown session cost is not rendered as a free request", () => {
  // Oracle: null means unknown; only an explicit numeric zero means $0.00.
  expect(formatSessionCost(null)).toBe("—")
  expect(formatSessionCost(0)).toBe("$0.00")
  expect(formatSessionCost(0.001)).toBe("<$0.01")
  expect(formatSessionCost(0.25)).toBe("$0.25")
})
