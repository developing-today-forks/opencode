import { describe, expect, test } from "bun:test"
import fc from "fast-check"
import { RepoSearchChunk } from "../src/repo-search/chunk"

const encoder = new TextEncoder()
const fatal = new TextDecoder("utf-8", { fatal: true })

const chunkAll = (bytes: Uint8Array, cuts: ReadonlyArray<number>) => {
  const chunker = RepoSearchChunk.make()
  const positions = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort((left, right) => left - right)
  const bounds = [0, ...positions, bytes.length]
  return [
    ...bounds.slice(1).flatMap((end, index) => chunker.push(bytes.subarray(bounds[index], end))),
    ...chunker.end(),
  ]
}

// Oracle: line of a byte offset counted directly over the original bytes.
const lineAt = (bytes: Uint8Array, offset: number) => 1 + bytes.subarray(0, offset).filter((byte) => byte === 10).length

const text = fc.string({
  unit: fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom("a", "z", " ", "{", '"') },
    { weight: 2, arbitrary: fc.constant("\n") },
    { weight: 2, arbitrary: fc.constantFrom("é", "中", "😀", "𝔘") },
    { weight: 1, arbitrary: fc.string({ unit: "grapheme", minLength: 1, maxLength: 1 }) },
  ),
  maxLength: 7000,
  size: "max",
})

describe("repository chunker", () => {
  test("chunks partition the exact UTF-8 bytes regardless of read boundaries", () => {
    let split = 0
    fc.assert(
      fc.property(text, fc.boolean(), fc.array(fc.nat(), { maxLength: 12 }), (generated, oneLine, cuts) => {
        // Without newlines every cut falls back to the code point boundary rule.
        const value = oneLine ? generated.replaceAll("\n", "") : generated
        const bytes = encoder.encode(value)
        const chunks = chunkAll(bytes, cuts)
        if (chunks.length > 2) split++
        // Oracle 1: concatenation reproduces the encoder's bytes, so no tail is dropped.
        expect(Buffer.concat(chunks.map((chunk) => chunk.bytes)).equals(Buffer.from(bytes))).toBe(true)
        // Oracle 2: one whole read gives the same chunks as arbitrary reads.
        expect(chunks.map((chunk) => chunk.end)).toEqual(chunkAll(bytes, []).map((chunk) => chunk.end))
        chunks.forEach((chunk, index) => {
          expect(chunk.bytes.length).toBeGreaterThan(0)
          expect(chunk.bytes.length).toBeLessThanOrEqual(RepoSearchChunk.MAX_BYTES)
          expect(chunk.start).toBe(index === 0 ? 0 : chunks[index - 1]!.end)
          // Oracle 3: the fatal decoder accepts every chunk, so no code point was split.
          expect(fatal.decode(chunk.bytes)).toBe(Buffer.from(bytes.subarray(chunk.start, chunk.end)).toString("utf8"))
          expect(chunk.startLine).toBe(lineAt(bytes, chunk.start))
          expect(chunk.endLine).toBe(lineAt(bytes, chunk.end - 1))
        })
      }),
      // Shrinking multi-kilobyte counterexamples takes minutes; report the first failure instead.
      { numRuns: 500, seed: 20261214, endOnFailure: true },
    )
    // The generator must actually reach multi-chunk inputs, or the property is vacuous.
    expect(split).toBeGreaterThan(100)
  })

  test("textual chunks agree with a fatal UTF-8 decoder over arbitrary bytes", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 5000, size: "max" }),
        fc.array(fc.nat(), { maxLength: 6 }),
        (bytes, cuts) => {
          const expected = fatalDecodes(bytes) && !bytes.includes(0)
          expect(chunkAll(bytes, cuts).every((chunk) => RepoSearchChunk.textual(chunk.bytes))).toBe(expected)
        },
      ),
      { numRuns: 2000, seed: 20261214, endOnFailure: true },
    )
  })

  test("a long single line and astral characters split at code point boundaries", () => {
    const line = encoder.encode("x".repeat(5000))
    expect(chunkAll(line, []).map((chunk) => [chunk.bytes.length, chunk.startLine, chunk.endLine])).toEqual([
      [2000, 1, 1],
      [2000, 1, 1],
      [1000, 1, 1],
    ])
    const astral = encoder.encode("a" + "😀".repeat(1000))
    const chunks = chunkAll(astral, [7, 1999, 2001])
    expect(chunks.map((chunk) => chunk.bytes.length)).toEqual([1997, 2000, 4])
    expect(chunks.map((chunk) => fatal.decode(chunk.bytes)).join("")).toBe("a" + "😀".repeat(1000))
  })
})

// Oracle: the platform's fatal decoder, an implementation independent of node:buffer's isUtf8.
function fatalDecodes(bytes: Uint8Array) {
  try {
    fatal.decode(bytes)
    return true
  } catch {
    return false
  }
}
