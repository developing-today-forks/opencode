import { expect, test } from "bun:test"
import fc from "fast-check"
import { RepoSearchRank } from "../src/repo-search/rank"

// Oracle: literal, hand-calculated min/max blend scores. These two known-answer cases require
// both semantic rescue and lexical protection, unlike a fixture that only rewards a dense ranker.
test("the approved docs blend rescues a semantic match without letting it replace a strong lexical answer", () => {
  const rescue = [
    { path: "docs/exact-words.md", lexical: 10, semantic: 0 },
    { path: "src/answer.ts", lexical: 8, semantic: 1 },
    { path: "unrelated.md", lexical: 0, semantic: 0 },
  ]
  const protect = [
    { path: "src/answer.ts", lexical: 10, semantic: 0 },
    { path: "docs/broad-topic.md", lexical: 5, semantic: 1 },
    { path: "unrelated.md", lexical: 0, semantic: 0 },
  ]
  const range = { lexical: { min: 0, max: 10 }, semantic: { min: 0, max: 1 } }
  const ranked = (rows: typeof rescue) =>
    rows
      .map((row) => ({ path: row.path, score: RepoSearchRank.blend(row.lexical, row.semantic, range) }))
      .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))

  expect(ranked(rescue)).toEqual([
    { path: "src/answer.ts", score: 0.8500000000000001 },
    { path: "docs/exact-words.md", score: 0.75 },
    { path: "unrelated.md", score: 0 },
  ])
  expect(ranked(protect)).toEqual([
    { path: "src/answer.ts", score: 0.75 },
    { path: "docs/broad-topic.md", score: 0.625 },
    { path: "unrelated.md", score: 0 },
  ])
})

test("a constant or absent scoring signal contributes zero, not NaN", () => {
  // Oracle: a constant signal carries no relative information, as in the preregistered rerun.
  expect(RepoSearchRank.normalize(4, { min: 4, max: 4 })).toBe(0)
  expect(RepoSearchRank.blend(0, 0.8, { lexical: { min: 0, max: 0 }, semantic: { min: 0, max: 1 } })).toBe(0.2)
})

test("normalization is bounded and invariant to positive affine score units", () => {
  // Oracle: rescaling units must not change a min/max-normalized score.
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 1000 }),
      fc.integer({ min: 1, max: 1000 }),
      fc.integer({ min: 1, max: 1000 }),
      fc.integer({ min: -1000, max: 1000 }),
      (value, width, scale, offset) => {
        const fraction = value / 1000
        const actual = RepoSearchRank.normalize(fraction * width * scale + offset, {
          min: offset,
          max: width * scale + offset,
        })
        expect(actual).toBeGreaterThanOrEqual(0)
        expect(actual).toBeLessThanOrEqual(1)
        expect(actual).toBeCloseTo(fraction, 9)
      },
    ),
    { numRuns: 1000, seed: 20261214 },
  )
})

test("unit-vector similarity follows independent orthogonal and antipodal oracles", () => {
  expect(RepoSearchRank.similarity([1, 0], new Float32Array([1, 0]))).toBe(1)
  expect(RepoSearchRank.similarity([1, 0], new Float32Array([0, 1]))).toBe(0)
  expect(RepoSearchRank.similarity([1, 0], new Float32Array([-1, 0]))).toBe(-1)
})
