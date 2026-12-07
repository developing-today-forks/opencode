/**
 * D5-S04 (#20094) property tests: stripping a decision `x-` envelope
 * returns exactly the standard System One request for any generated
 * input; x-fields never change the standard request.
 *
 * Oracle: semantic equality after JSON parsing/canonical serialization
 * (the #9399 parsed-object decision); preserving the caller's original
 * whitespace or raw JSON bytes is explicitly out of scope.
 */
import { describe, expect, test } from "bun:test"
import * as fc from "fast-check"
import { SystemOne } from "@opencode/core/systemone"

const jsonValue = fc.jsonValue()

/** Top-level envelope keys always start with `x-`. */
const envelopeKey = fc
  .string({ minLength: 1, maxLength: 12 })
  .map((suffix) => `x-${suffix}`)

/** Extra standard (non-x) keys: never `x-`-prefixed, never the named fields. */
const extraKey = fc
  .string({ minLength: 1, maxLength: 12 })
  .filter((key) => !key.startsWith("x-") && !["model", "state", "questions"].includes(key))

const standardArb = fc.record({
  model: fc.string({ minLength: 1, maxLength: 40 }),
  state: jsonValue,
  questions: jsonValue,
})

const extrasArb = fc.dictionary(extraKey, jsonValue, { maxKeys: 4 })

/** Random top-level `x-*` envelope with nested JSON values; `x-clauses` is generated explicitly in half the cases. */
const envelopeArb = fc
  .tuple(fc.dictionary(envelopeKey, jsonValue, { maxKeys: 5 }), fc.boolean(), fc.array(jsonValue, { maxLength: 5 }))
  .map(([envelope, withClauses, clauses]) => (withClauses ? { ...envelope, "x-clauses": clauses } : envelope))

const bodyArb = fc
  .tuple(standardArb, extrasArb, envelopeArb)
  .map(([standard, extras, envelope]) => ({
    body: { ...standard, ...extras, ...envelope },
    expected: { ...standard, ...extras },
  }))

describe("stripSystemOneEnvelope (D5-S04 property)", () => {
  test("strip(with_x) deep-equals the standard projection for 600 generated requests", () => {
    fc.assert(
      fc.property(bodyArb, ({ body, expected }) => {
        const stripped = SystemOne.stripSystemOneEnvelope(body)
        expect(stripped).toEqual(expected)
        // Semantic (post-parse/canonical-serialization) equality, not raw bytes.
        // Canonicalize BOTH sides: a raw JSON round-trip rewrites values
        // like -0 to 0, so comparing the round-tripped strip against the
        // un-round-tripped expectation would fail on representation, not
        // on the strip. The oracle is equality of the canonical forms.
        expect(JSON.parse(JSON.stringify(stripped))).toEqual(JSON.parse(JSON.stringify(expected)))
        // No top-level x- key survives the strip.
        expect(Object.keys(stripped).some((key) => key.startsWith("x-"))).toBe(false)
      }),
      { numRuns: 600 },
    )
  })

  test("strip is idempotent for 600 generated requests", () => {
    fc.assert(
      fc.property(bodyArb, ({ body }) => {
        const once = SystemOne.stripSystemOneEnvelope(body)
        expect(SystemOne.stripSystemOneEnvelope(once)).toEqual(once)
      }),
      { numRuns: 600 },
    )
  })

  test("nested x-* data inside state/questions is preserved untouched", () => {
    const body = {
      model: "opencode-route/decision",
      state: { "x-clauses": [{ keep: true }], nested: { "x-deep": [1, 2, 3] } },
      questions: { q1: { "x-note": "keep me" } },
      "x-clauses": [{ drop: true }],
      "x-effort": "high",
    }
    expect(SystemOne.stripSystemOneEnvelope(body)).toEqual({
      model: "opencode-route/decision",
      state: { "x-clauses": [{ keep: true }], nested: { "x-deep": [1, 2, 3] } },
      questions: { q1: { "x-note": "keep me" } },
    })
  })

  test("a body without x- fields is returned unchanged; an x-only body strips to {}", () => {
    const plain = { model: "m", state: { a: 1 }, questions: {} }
    expect(SystemOne.stripSystemOneEnvelope(plain)).toEqual(plain)
    expect(SystemOne.stripSystemOneEnvelope({ "x-session": "s", "x-max-tries": 2 })).toEqual({})
  })
})
