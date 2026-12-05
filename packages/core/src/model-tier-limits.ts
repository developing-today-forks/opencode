export const METRICS = ["input", "output", "cache", "total"] as const

export type Metric = (typeof METRICS)[number]
export type TokenLimits = Readonly<Record<Metric, number | null>>
export type LimitSource = Partial<Record<Metric, number | null | undefined>>

/** The strictest positive known cap for each metric; missing and non-positive caps stay unknown. */
export function strictest(...sources: readonly LimitSource[]): TokenLimits {
  return Object.fromEntries(
    METRICS.map((metric) => {
      const values = sources
        .map((source) => source[metric])
        .filter(
          (value): value is number =>
            value !== undefined && value !== null && Number.isSafeInteger(value) && value > 0,
        )
      return [metric, values.length === 0 ? null : Math.min(...values)]
    }),
  ) as TokenLimits
}

/** Return the request metrics that are known to exceed their effective caps. */
export function exceeded(request: LimitSource, limits: TokenLimits): Metric[] {
  return METRICS.filter((metric) => {
    const size = request[metric]
    const cap = limits[metric]
    return Number.isSafeInteger(size) && (size as number) >= 0 && cap !== null && (size as number) > cap
  })
}
