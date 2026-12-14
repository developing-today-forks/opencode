export * as RepoSearchRank from "./rank.js"

export type Range = { readonly min: number; readonly max: number }

// Approved from the 2026-12-14 docs/code rerun, not the separate tool/skill experiment.
// Keep tool lookup's ranker independent of this repository-content policy.
export const ARCTIC_WEIGHT = 0.25

export const normalize = (value: number, range: Range) =>
  range.max > range.min ? (value - range.min) / (range.max - range.min) : 0

/** Per-query min/max normalization gives the lexical and cosine scores comparable ranges. */
export const blend = (
  lexical: number,
  semantic: number,
  range: { readonly lexical: Range; readonly semantic: Range },
) => (1 - ARCTIC_WEIGHT) * normalize(lexical, range.lexical) + ARCTIC_WEIGHT * normalize(semantic, range.semantic)

/** Embeddings are unit-normalized at the embedding boundary; no vectors are retained by the ranker. */
export const similarity = (query: ReadonlyArray<number>, vector: Float32Array) => {
  let score = 0
  for (let index = 0; index < query.length; index++) score += query[index]! * vector[index]!
  return score
}
