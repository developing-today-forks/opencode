import type { QuotaContext, QuotaCredentialRow, QuotaProvider, QuotaResult } from "./types.js"
import { buildResult, credentialRows } from "./utils.js"
import { provider as antigravity } from "./providers/antigravity.js"
import { provider as claude } from "./providers/claude.js"
import { provider as clinePass } from "./providers/cline-pass.js"
import { provider as openai } from "./providers/openai.js"
import { provider as commandCode } from "./providers/command-code.js"
import { provider as deepseek } from "./providers/deepseek.js"
import { provider as exaone } from "./providers/exaone.js"
import { provider as google } from "./providers/google.js"
import { provider as groq } from "./providers/groq.js"
import { provider as meta } from "./providers/meta.js"
import { provider as mistral } from "./providers/mistral.js"
import { provider as opencodeGo } from "./providers/opencode-go.js"
import { provider as opendesign } from "./providers/opendesign.js"
import { provider as openrouter } from "./providers/openrouter.js"
import { provider as turso } from "./providers/turso.js"

export type * from "./types.js"
export * from "./utils.js"
export { cdpPageFetch, cdpBaseOf, isSessionExpiredStatus } from "./cdp.js"
export { parseMistralBudget } from "./providers/mistral.js"
export { parseSubscriptionQuota, parseBillingBanner } from "./providers/meta.js"
export {
  tursoWindows,
  resolveTursoLimits,
  TURSO_LIMITS,
  TURSO_PLAN_LIMITS,
  TURSO_SECRET_NAME,
} from "./providers/turso.js"
export { parseCommandCodeCredits, MONTHLY_INCLUDED_CREDITS } from "./providers/command-code.js"
export {
  parseCodingPlanWindows,
  normalizeOpenDesignCredential,
  fetchOpenDesignSessionQuota,
  SESSION_EXPIRED_ERROR as OPENDESIGN_SESSION_EXPIRED_ERROR,
  type OpenDesignCredential,
} from "./providers/opendesign.js"
export { parseGroqResetSeconds, NO_QUOTA_SURFACE } from "./providers/groq.js"
export { KEY_EXPIRES_AT as EXAONE_KEY_EXPIRES_AT } from "./providers/exaone.js"
export { toClaudeUsage, findClaudeCredential } from "./providers/claude.js"

/**
 * The quota registry — one entry per provider that owns a quota
 * function. The built-in turso fetcher is registered alongside the
 * credential providers: the default listing always carries its row
 * (an error row when its token cannot resolve, never silence).
 */
export const quotaProviders: QuotaProvider[] = [
  antigravity,
  claude,
  clinePass,
  openai,
  commandCode,
  deepseek,
  exaone,
  google,
  groq,
  meta,
  mistral,
  opencodeGo,
  opendesign,
  openrouter,
  turso,
]

const registry = new Map(quotaProviders.map((provider) => [provider.providerId, provider]))

export const getQuotaProvider = (providerId: string): QuotaProvider | undefined => registry.get(providerId)

// The disabled filter keys on the provider's `disabledBy` (by
// default its own quota id): since the #1823 rename the fleet quota
// ids equal the config provider ids, so the renamed providers pin
// `disabledBy` to their pre-rename quota ids (`claude`,
// `command-code`, `antigravity`) — config disabled_providers must
// not hide live quota rows, and alias matching would hide more —
// the module's rule, kept.

const disabledIdsOf = (provider: QuotaProvider): string[] => provider.disabledBy ?? [provider.providerId]

export const isProviderDisabled = (ctx: QuotaContext, provider: QuotaProvider): boolean =>
  disabledIdsOf(provider).some((id) => ctx.disabledProviders.has(id))

const credentialIsUsable = (provider: QuotaProvider, ctx: QuotaContext, row: QuotaCredentialRow) => {
  const verdict: unknown = provider.isCredentialUsable!(ctx, row)
  if (typeof verdict === "boolean") return verdict
  // Attach a rejection handler before reporting a contract violation: a
  // rejected async predicate must not become an unhandled rejection.
  void Promise.resolve(verdict).catch(() => {})
  throw new TypeError(`Quota provider ${provider.providerId} returned a non-boolean credential usability verdict`)
}

const isUsabilityContractViolation = (error: unknown): boolean =>
  error instanceof TypeError && error.message.includes("non-boolean credential usability verdict")

const resolveInstanceProvider = (ctx: QuotaContext, instanceId: string) => {
  const instance = ctx.instances.get(instanceId)
  if (!instance) return null
  const claimants = quotaProviders.filter((provider) =>
    (provider.credentialAliases ?? [provider.providerId]).includes(instance.base),
  )
  if (claimants.length === 0) return null
  // One base can be claimed by two providers whose credentials differ
  // in shape — base "google" is claimed by _antigravity (Google OAuth
  // rows carrying a refresh token) and by google (AI Studio API-key
  // project rows). The instance belongs to the first claimant whose
  // credential-usability hook accepts one of its rows; a claimant
  // without the hook defers to the per-credential fetch and accepts
  // by default. When no claimant accepts a row, the first claimant
  // keeps the instance (the pre-tie-break behavior).
  if (claimants.length > 1) {
    const rows = credentialRows(ctx, [instanceId])
    const winner = claimants.find(
      (provider) => !provider.isCredentialUsable || rows.some((row) => credentialIsUsable(provider, ctx, row)),
    )
    if (winner) return { provider: winner, instance }
  }
  return { provider: claimants[0]!, instance }
}

/**
 * Providers with a usable credential, plus the configured provider
 * instances that have one, plus the built-in turso fetcher.
 * Providers turned off in config (`disabled_providers`) are left out
 * unless `includeDisabled` is set. Fetching one by name always works:
 * the filter governs the listing, never an explicit ask
 * (developing-today/code#6125).
 */
/**
 * A configuration probe that threw during listing (#1729): the
 * provider is neither confirmed configured nor confirmed absent —
 * the listing contract is that it surfaces as an error row, never
 * as a silent omission (a named ask bypasses the listing filter and
 * may still answer, so omission makes the two resolutions disagree).
 */
export interface QuotaProbeFailure {
  providerId: string
  providerName: string
  error: string
}

/** The error row a probe failure publishes in a listing. */
export const quotaProbeFailureResult = (failure: QuotaProbeFailure): QuotaResult =>
  buildResult({
    providerId: failure.providerId,
    providerName: failure.providerName,
    ok: false,
    configured: true,
    error: `Quota configuration probe failed: ${failure.error}`,
    failureClass: "probe-failed",
  })

const probeErrorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export interface ConfiguredQuotaProviders {
  providerIds: string[]
  probeFailures: QuotaProbeFailure[]
}

/**
 * The listing, with probe failures carried alongside the configured
 * ids instead of dropped: callers that render results (the CLI
 * handler, `fetchAllQuota`) emit one error row per failure, so every
 * provider the listing probed appears exactly once — as a fetch
 * target or as an error row (#1729).
 */
/**
 * Deadline for one provider configuration probe in the listing. A probe
 * can park on an OS credential store — the Antigravity probe's Secret
 * Service read can sit behind a locked-keyring prompt indefinitely — and
 * the listing runs before any leg or total-run deadline in
 * `fetchAllQuota` applies, so an unbounded probe froze the whole quota
 * run before it reached its bounded fetch stage (#3175). A probe that
 * exceeds the deadline lands as a probe failure, exactly like a probe
 * that throws: the provider gets an error row, never a silent omission.
 */
export const QUOTA_PROBE_DEADLINE_MS = 10_000

export const withQuotaProbeDeadline = async <T>(
  providerId: string,
  work: Promise<T>,
  deadlineMs: number = QUOTA_PROBE_DEADLINE_MS,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(
            `quota configuration probe for provider "${providerId}" exceeded the ${deadlineMs}ms probe deadline`,
          )
          err.name = "QuotaProbeDeadlineError"
          reject(err)
        }, deadlineMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const listConfiguredQuotaProvidersDetailed = async (
  ctx: QuotaContext,
  {
    includeDisabled = false,
    probeDeadlineMs = QUOTA_PROBE_DEADLINE_MS,
  }: { includeDisabled?: boolean; probeDeadlineMs?: number } = {},
): Promise<ConfiguredQuotaProviders> => {
  const configured: string[] = []
  const probeFailures: QuotaProbeFailure[] = []
  for (const provider of quotaProviders) {
    if (provider.providerId === turso.providerId) continue
    try {
      if (await withQuotaProbeDeadline(provider.providerId, provider.isConfigured(ctx), probeDeadlineMs))
        configured.push(provider.providerId)
    } catch (error) {
      probeFailures.push({
        providerId: provider.providerId,
        providerName: provider.providerName,
        error: probeErrorMessage(error),
      })
    }
  }

  const visible = includeDisabled
    ? configured
    : configured.filter((id) => {
        const provider = registry.get(id)
        return provider ? !isProviderDisabled(ctx, provider) : true
      })

  const foldedBases = new Set<string>()
  for (const instanceId of ctx.instances.keys()) {
    if (!includeDisabled && ctx.disabledProviders.has(instanceId)) continue
    const resolved = resolveInstanceProvider(ctx, instanceId)
    if (!resolved?.provider.fetchQuotaForCredential) continue
    const rows = credentialRows(ctx, [instanceId])
    // A row is usable when the provider's row-scoped hook judges it
    // usable, else when the base provider, given that row alone under
    // its base integration id, reads as configured (the module's
    // isCredentialUsable rule — the same verdict fetchPerCredential
    // awaits, so the listing and the fetch agree).
    let usable = false
    for (const row of rows) {
      try {
        if (resolved.provider.isCredentialUsable) {
          if (credentialIsUsable(resolved.provider, ctx, row)) {
            usable = true
            break
          }
          continue
        }
        const single: QuotaContext = {
          ...ctx,
          credentials: [{ ...row, integrationID: resolved.instance.base, active: true }],
        }
        if (await withQuotaProbeDeadline(resolved.provider.providerId, resolved.provider.isConfigured(single), probeDeadlineMs)) {
          usable = true
          break
        }
      } catch (error) {
        // The contract-violation TypeError is a provider bug, not a
        // judgment failure: it propagates (#3204), as it already does
        // on the catalogue path.
        if (isUsabilityContractViolation(error)) throw error
        // A row that cannot be judged is not usable.
      }
    }
    if (!usable) continue
    visible.push(instanceId)
    if (resolved.provider.foldInstanceCredentials) foldedBases.add(resolved.provider.providerId)
  }

  for (const baseId of foldedBases) {
    if (visible.includes(baseId)) continue
    const provider = registry.get(baseId)
    if (!provider) continue
    if (!includeDisabled && isProviderDisabled(ctx, provider)) continue
    visible.push(baseId)
  }

  // The built-in turso fetcher is part of every default listing,
  // subject to the same disabled filter as every other provider
  // (#1923): a `disabled_providers` entry naming turso leaves it out
  // unless `includeDisabled` is set, so a default run never fetches it.
  if (includeDisabled || !isProviderDisabled(ctx, turso)) visible.push(turso.providerId)
  // A probe failure on a disabled provider is not surfaced: the
  // provider is out of the listing by configuration, not by accident.
  const visibleFailures = probeFailures.filter((failure) => {
    if (visible.includes(failure.providerId)) return false
    if (includeDisabled) return true
    const provider = registry.get(failure.providerId)
    return provider ? !isProviderDisabled(ctx, provider) : true
  })
  return { providerIds: visible, probeFailures: visibleFailures }
}

export const listConfiguredQuotaProviders = async (
  ctx: QuotaContext,
  { includeDisabled = false, probeDeadlineMs }: { includeDisabled?: boolean; probeDeadlineMs?: number } = {},
): Promise<string[]> =>
  (await listConfiguredQuotaProvidersDetailed(ctx, { includeDisabled, probeDeadlineMs })).providerIds

export interface QuotaCatalogueEntry {
  id: string
  name: string
  aliases: string[]
  disabled: boolean
  instanceOf?: string
}

/** Every dispatchable provider and configured instance, with the names a caller may resolve it by. */
export const listQuotaProviderCatalogue = (ctx: QuotaContext): QuotaCatalogueEntry[] => {
  const entries: QuotaCatalogueEntry[] = quotaProviders.map((provider) => ({
    id: provider.providerId,
    name: provider.providerName,
    aliases: [...new Set([...provider.aliases, ...(provider.credentialAliases ?? [])])],
    disabled: isProviderDisabled(ctx, provider),
  }))
  for (const [instanceId, instance] of ctx.instances) {
    const resolved = resolveInstanceProvider(ctx, instanceId)
    if (!resolved) continue
    entries.push({
      id: instanceId,
      name: instance.name ?? resolved.provider.providerName,
      aliases: [],
      disabled: ctx.disabledProviders.has(instanceId),
      instanceOf: resolved.provider.providerId,
    })
  }
  return entries
}

/** Resolve a user-supplied name (id, display name, or alias, case-insensitive) to a canonical dispatch id. */
export const resolveQuotaProviderName = (ctx: QuotaContext, name: string): string | null => {
  const normalized = name.trim().toLowerCase()
  if (!normalized) return null
  for (const entry of listQuotaProviderCatalogue(ctx)) {
    if (entry.id.toLowerCase() === normalized) return entry.id
    if (entry.name.toLowerCase() === normalized) return entry.id
    if (entry.aliases.some((alias) => alias.toLowerCase() === normalized)) return entry.id
  }
  return null
}

const labelResult = (
  result: QuotaResult,
  resultProviderId: string,
  row: QuotaCredentialRow | undefined,
  resultProviderName?: string,
): QuotaResult => {
  const labeled: QuotaResult = { ...result, providerId: resultProviderId }
  if (resultProviderName) labeled.providerName = resultProviderName
  if (row) {
    labeled.credentialId = row.id
    labeled.credentialActive = row.active
    if (row.label) labeled.credentialLabel = row.label
  }
  return labeled
}

const fetchPerCredential = async (
  provider: QuotaProvider,
  ctx: QuotaContext,
  options: { resultProviderId: string; resultProviderName?: string; integrationIds: string[]; authKey: string },
): Promise<QuotaResult[] | null> => {
  if (!provider.fetchQuotaForCredential) return null
  const rows = credentialRows(ctx, options.integrationIds)
  // Only rows the provider can actually use participate (the module's
  // isCredentialUsable rule, verdict awaited): a key row sharing an
  // integration id with an OAuth account must not emit a spurious
  // "Not configured" result next to the working one.
  const usable: QuotaCredentialRow[] = []
  for (const row of rows) {
    try {
      if (provider.isCredentialUsable) {
        if (credentialIsUsable(provider, ctx, row)) usable.push(row)
        continue
      }
      const single: QuotaContext = {
        ...ctx,
        credentials: [{ ...row, integrationID: options.authKey, active: true }],
      }
      if (await withQuotaProbeDeadline(provider.providerId, provider.isConfigured(single))) usable.push(row)
    } catch (error) {
      // The contract-violation TypeError is a provider bug, not a
      // judgment failure: it propagates (#3204), as it already does
      // on the catalogue path.
      if (isUsabilityContractViolation(error)) throw error
      // A row that cannot be judged is not usable.
    }
  }
  if (usable.length === 0) return null
  const results: QuotaResult[] = []
  for (const row of usable) {
    const result = await provider.fetchQuotaForCredential(ctx, row)
    results.push(labelResult(result, options.resultProviderId, row, options.resultProviderName))
  }
  return results
}

const fetchInstanceResults = async (ctx: QuotaContext, providerId: string): Promise<QuotaResult[] | null> => {
  const resolved = resolveInstanceProvider(ctx, providerId)
  if (!resolved?.provider.fetchQuotaForCredential) return null
  const results = await fetchPerCredential(resolved.provider, ctx, {
    resultProviderId: providerId,
    resultProviderName: resolved.instance.name,
    integrationIds: [providerId],
    authKey: resolved.instance.base,
  })
  if (results) return results
  return [
    buildResult({
      providerId,
      providerName: resolved.instance.name ?? providerId,
      ok: false,
      configured: false,
      error: "Not configured",
    }),
  ]
}

const fetchFoldedInstanceResults = async (
  provider: QuotaProvider,
  ctx: QuotaContext,
  providerId: string,
): Promise<QuotaResult[]> => {
  const results: QuotaResult[] = []
  for (const instanceId of ctx.instances.keys()) {
    if (ctx.disabledProviders.has(instanceId)) continue
    const resolved = resolveInstanceProvider(ctx, instanceId)
    if (resolved?.provider.providerId !== providerId) continue
    const folded = await fetchPerCredential(provider, ctx, {
      resultProviderId: providerId,
      resultProviderName: resolved.instance.name,
      integrationIds: [instanceId],
      authKey: resolved.instance.base,
    })
    if (folded) results.push(...folded)
  }
  return results
}

/**
 * One result per usable stored credential of a provider (each labeled
 * with its credential row), or the single active-credential result for
 * providers without a per-credential fetch.
 */
export const fetchQuotaForProviderInstances = async (ctx: QuotaContext, providerId: string): Promise<QuotaResult[]> => {
  const provider = registry.get(providerId)
  if (!provider) {
    return (
      (await fetchInstanceResults(ctx, providerId)) ?? [
        buildResult({
          providerId,
          providerName: providerId,
          ok: false,
          configured: false,
          error: "Unsupported provider",
        }),
      ]
    )
  }

  if (!provider.fetchQuotaForCredential) {
    return [await provider.fetchQuota(ctx)]
  }

  const results = await fetchPerCredential(provider, ctx, {
    resultProviderId: providerId,
    integrationIds: provider.credentialAliases ?? [providerId],
    authKey: providerId,
  })

  if (provider.foldInstanceCredentials) {
    const folded = await fetchFoldedInstanceResults(provider, ctx, providerId)
    if (folded.length > 0) return [...(results ?? []), ...folded]
  }
  return results ?? [await provider.fetchQuota(ctx)]
}

/**
 * Per-provider deadline for a full quota run. Legs are awaited
 * serially, so one wedged leg freezes the entire run: on
 * 2026-11-16 the antigravity leg blocked forever on a Secret
 * Service read parked behind a locked gnome-keyring unlock
 * prompt, the quota subcommand never returned, and every fleet
 * quota gatherer tick died on its 240s subcommand cap with all
 * pool reads frozen. A leg that exceeds the deadline (or
 * throws) now lands as an error result for that provider only
 * and the run completes. 60s sits well above the slowest
 * healthy leg observed (~35s) and well below the gatherer cap.
 */
export const QUOTA_LEG_DEADLINE_MS = 60_000

/**
 * Overall deadline for a full `fetchAllQuota()` run (#2883). The
 * per-leg deadline alone does not bound cumulative time: legs are
 * awaited serially, so several stalled providers could each consume
 * a full 60s leg deadline and together exceed the fleet quota
 * gatherer's 240s subcommand cap, losing every pool read for that
 * tick. A run therefore also carries a total budget: each leg gets
 * at most the time remaining in the budget, and once the budget is
 * exhausted every remaining provider lands immediately as a
 * leg-timeout error row instead of starting a new leg. 120s is
 * half the gatherer cap, leaving headroom for the gatherer's own
 * work after the run returns.
 */
export const QUOTA_TOTAL_DEADLINE_MS = 120_000

export const withQuotaLegDeadline = async <T>(
  providerId: string,
  work: Promise<T>,
  deadlineMs: number = QUOTA_LEG_DEADLINE_MS,
  deadlineKind: "leg" | "total run" = "leg",
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`quota provider "${providerId}" exceeded the ${deadlineMs}ms ${deadlineKind} deadline`)
          err.name = "QuotaLegDeadlineError"
          reject(err)
        }, deadlineMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Fetch every configured provider (the default `opencode quota` run). */
export const fetchAllQuota = async (
  ctx: QuotaContext,
  {
    includeDisabled = false,
    deadlineMs,
    totalDeadlineMs = QUOTA_TOTAL_DEADLINE_MS,
    probeDeadlineMs,
  }: { includeDisabled?: boolean; deadlineMs?: number; totalDeadlineMs?: number; probeDeadlineMs?: number } = {},
): Promise<{ providerId: string; results: QuotaResult[] }[]> => {
  // The total budget starts before the listing: configuration probes are
  // part of the run, and a stalled probe must not consume time outside
  // the budget the legs are accounted against (#3175).
  const startedAt = Date.now()
  const { providerIds, probeFailures } = await listConfiguredQuotaProvidersDetailed(ctx, {
    includeDisabled,
    probeDeadlineMs,
  })
  // A stalled provider must not consume the whole budget before other
  // configured providers get a chance to return their independent result.
  const out = await Promise.all(
    providerIds.map(async (id) => {
      const remainingMs = totalDeadlineMs - (Date.now() - startedAt)
      if (remainingMs <= 0) {
        // Total run budget exhausted (#2883): do not start another
        // leg; this provider still gets its own leg-timeout row.
        return {
          providerId: id,
          results: [
            buildResult({
              providerId: id,
              providerName: id,
              ok: false,
              configured: true,
              error: `quota provider "${id}" exceeded the ${totalDeadlineMs}ms total run deadline`,
              failureClass: "leg-timeout",
            }),
          ],
        }
      }
      const legDeadlineMs = Math.min(deadlineMs ?? QUOTA_LEG_DEADLINE_MS, remainingMs)
      const deadlineKind = remainingMs < (deadlineMs ?? QUOTA_LEG_DEADLINE_MS) ? "total run" : "leg"
      try {
        return {
          providerId: id,
          results: await withQuotaLegDeadline(
            id,
            fetchQuotaForProviderInstances(ctx, id),
            legDeadlineMs,
            deadlineKind,
          ),
        }
      } catch (err) {
        return {
          providerId: id,
          results: [
            buildResult({
              providerId: id,
              providerName: id,
              ok: false,
              configured: true,
              error: err instanceof Error ? err.message : String(err),
              failureClass:
                err instanceof Error && err.name === "QuotaLegDeadlineError" ? "leg-timeout" : "leg-error",
            }),
          ],
        }
      }
    }),
  )
  for (const failure of probeFailures) {
    out.push({ providerId: failure.providerId, results: [quotaProbeFailureResult(failure)] })
  }
  return out
}
