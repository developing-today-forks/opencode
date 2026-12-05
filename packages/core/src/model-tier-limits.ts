export const METRICS = ["input", "output", "cache", "total"] as const

export type Metric = (typeof METRICS)[number]
export type TokenLimits = Readonly<Record<Metric, number | null>>
export type LimitSource = Partial<Record<Metric, number | null | undefined>>

/** The strictest positive known cap for each metric; missing and non-positive caps stay unknown. */
export function strictest(...sources: readonly LimitSource[]): TokenLimits {
  for (const source of sources) {
    for (const metric of METRICS) {
      const value = source[metric]
      if (value !== undefined && value !== null && (!Number.isSafeInteger(value) || value <= 0))
        throw new RangeError(`${metric} limit must be a positive integer or null`)
    }
  }
  const limits = Object.fromEntries(
    METRICS.map((metric) => {
      const values = sources
        .map((source) => source[metric])
        .filter((value): value is number => value !== undefined && value !== null)
      return [metric, values.length === 0 ? null : Math.min(...values)]
    }),
  ) as TokenLimits
  if (limits.cache !== null && limits.input !== null && limits.cache > limits.input)
    throw new RangeError("cache limit cannot exceed input limit")
  return limits
}

/** Return the request metrics that are known to exceed their effective caps. */
export function exceeded(request: LimitSource, limits: TokenLimits): Metric[] {
  return METRICS.filter((metric) => {
    const size = request[metric]
    const cap = limits[metric]
    return Number.isSafeInteger(size) && (size as number) >= 0 && cap !== null && (size as number) > cap
  })
}
