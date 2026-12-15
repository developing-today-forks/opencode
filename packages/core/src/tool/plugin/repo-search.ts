export * as RepoSearchTool from "./repo-search.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { TextBoundary } from "@opencode/util/text-boundary"
import { Effect, Exit, Schema, Scope, Semaphore, Stream } from "effect"
import { Config } from "../../config.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { RepoSearch } from "../../repo-search.js"
import { RelativePath } from "../../schema.js"
import { SessionSystemPrompt } from "../../session/system-prompt.js"
import { ToolOutput } from "../../tool-output.js"
import { ToolSearch } from "../search.js"

export const name = "repo_search"
export const MAX_QUERY_LENGTH = 1_000
/** Code units of chunk text shown per result; a chunk is at most 2,000 bytes. */
export const SNIPPET_LENGTH = 800
/** Code units kept of a scan error, ranking reason or pause reason, in content and machine output alike. */
export const DETAIL_LENGTH = 300

export const Input = Schema.Struct({
  query: Schema.String.check(
    Schema.makeFilter((query: string) => query.trim().length > 0, { expected: "a query that is not blank" }),
    Schema.isMaxLength(MAX_QUERY_LENGTH),
  ).annotate({
    description: "What to find: a question, concept, identifier or phrase. Natural language works.",
  }),
  path: Schema.optionalKey(RelativePath).annotate({
    description:
      "Directory to search, indexed as one whole root (default: the current working directory). It selects the root; it does not filter another root's results, so prefer the repository root.",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: RepoSearch.MAX_LIMIT }))).annotate(
    {
      description: `Maximum number of files to return (default ${RepoSearch.DEFAULT_LIMIT}, at most ${RepoSearch.MAX_LIMIT}).`,
    },
  ),
})

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Output = Schema.Struct({
  root: Schema.String,
  method: Schema.Literals(["hybrid", "partial-hybrid", "lexical"]),
  reason: Schema.optionalKey(Schema.String),
  coverage: Schema.Struct({
    state: Schema.Literals(["current", "warming", "partial", "stale"]),
    watch: Schema.Literals(["watching", "unavailable", "lost"]),
    scan: Schema.Literals(["never", "complete", "partial"]),
    scanError: Schema.optionalKey(Schema.String),
    reconcileError: Schema.optionalKey(Schema.String),
    files: Count,
    chunks: Count,
    unreadable: Count,
    embeddings: Schema.optionalKey(Schema.Struct({ embedded: Count, pending: Count, failed: Count })),
    paused: Schema.optionalKey(Schema.String),
    /** A large directory answered from a complete scan this old, without another pass. */
    reusedScanAgeMs: Schema.optionalKey(Count),
  }),
  results: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      startLine: Count,
      endLine: Count,
      score: Schema.Number,
      snippet: Schema.String,
    }),
  ),
  /** Results left out to fit the output limit. */
  omitted: Count,
})
type Output = typeof Output.Type

const DESCRIPTION = [
  "Search a local directory's docs and code by meaning and keywords, ranked 75% BM25 and 25% local Snowflake Arctic embeddings.",
  "Use it to find where something is implemented, configured or documented when you do not know exact names; use grep for exact text and glob for file names.",
  "`path` chooses the directory to search, which is indexed as its own root; it is not a filter on a larger root's results.",
  "Returns ranked file and line snippets, the ranking method used, and index coverage: current, warming (still indexing; results cover files indexed so far), partial (the scan could not read everything) or stale (no live file watch or the last reconciliation failed).",
  "Snippets are excerpts; confirm exact claims with read or grep.",
].join(" ")

/** Repository search over the process-global index; this Location's claim holds its watches and background work. */
export const Plugin = {
  id: "opencode.tool.repo-search",
  effect: Effect.fn("RepoSearchTool.Plugin")(function* (ctx: Context) {
    const repoSearch = yield* RepoSearch.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service
    const flags = yield* Flag.Service
    const scope = yield* Scope.Scope
    const enabled = () => flags.current().repo_search.enabled
    const disabled = () => new ToolFailure({ message: "repo_search is disabled by configuration" })

    // Created by the first search, so a Location that never searches opens no index and starts no watch.
    const lock = Semaphore.makeUnsafe(1)
    let current: { readonly scope: Scope.Closeable; readonly claim: RepoSearch.Claim } | undefined
    const claim = lock.withPermit(
      Effect.gen(function* () {
        if (!enabled()) return yield* disabled()
        if (current) return current.claim
        const child = yield* Scope.fork(scope)
        current = { scope: child, claim: yield* repoSearch.claim.pipe(Scope.provide(child)) }
        return current.claim
      }),
    )
    // Disabling stops this Location's watches and background work; the shared index stays for other Locations.
    yield* flags.changes().pipe(
      Stream.filter((keys) => keys.has("repo_search") && !enabled()),
      Stream.runForEach(() =>
        lock.withPermit(
          Effect.suspend(() => {
            const released = current
            current = undefined
            return released ? Scope.close(released.scope, Exit.void) : Effect.void
          }),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    const guide = (event: { system: Array<{ text: string }>; tools: Record<string, unknown> }) =>
      Effect.sync(() => {
        const system = event.system[0]
        if (system)
          event.system[0] = {
            ...system,
            text: SessionSystemPrompt.withToolGuidance(system.text, Object.keys(event.tools)),
          }
      })
    // Compaction reuses the normal request's prefix, so it gets the same guidance.
    yield* ctx.session.hook("context", guide)
    yield* ctx.session.hook("compaction", guide)
    yield* ctx.session.hook("generate", guide)

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.add({
          name,
          options: { codemode: false },
          description: DESCRIPTION,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              // A snapshot captured before the flag was turned off still refuses.
              if (!enabled()) return yield* disabled()
              const display = input.path ?? "."
              const target = yield* access.resolve({ path: display, kind: "directory" })
              if (target.machine || !target.environment.local || !target.environment.available)
                return yield* new ToolFailure({
                  message: `repo_search only indexes directories on this computer; ${display} is on ${target.environment.id}`,
                })
              yield* ToolSearch.available(target.environment)
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: name,
                resources: [input.query],
                save: ["*"],
                metadata: { path: input.path, limit: input.limit },
                ...Permission.invocation(context),
              })
              const type = yield* ToolSearch.pathType(target.environment.files, target.absolute, display)
              if (type !== "directory")
                return yield* new ToolFailure({ message: `repo_search path must be a directory: ${display}` })
              const active = yield* claim
              const result = yield* active.search({
                root: target.absolute,
                query: input.query.trim(),
                limit: input.limit ?? RepoSearch.DEFAULT_LIMIT,
                sessionID: context.sessionID,
              })
              return render(
                result,
                // Relative to the path as selected, so a symlinked selection keeps Location-relative paths.
                (hit) => ToolSearch.resultPath(target, target.absolute, hit, location.directory),
                Config.latest(yield* config.entries(), "tool_output")?.max_bytes ?? ToolOutput.MAX_BYTES,
              )
            }).pipe(
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                if (error._tag === "RepoSearch.SearchError") return new ToolFailure({ message: error.message })
                return new ToolFailure({ message: `Unable to search ${input.path ?? "."}`, error })
              }),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}

/**
 * Shows whole results up to the output byte limit; the machine output carries exactly the shown results. Details
 * are clipped and the header is cut to the limit too, so no error text can push the content past it.
 */
const render = (result: RepoSearch.Result, locate: (path: string) => ToolSearch.ResultPath, maxBytes: number) => {
  const scanError = clip(result.coverage.status.scanError)
  const status = scanError === undefined ? result.coverage.status : { ...result.coverage.status, scanError }
  const reconcileError = clip(result.coverage.reconcileError)
  const reason = clip(result.reason)
  const paused = clip(result.coverage.paused)
  const embeddings = status.embeddings
  const detailed = {
    ...result,
    ...(reason ? { reason } : {}),
    coverage: {
      ...result.coverage,
      status,
      ...(reconcileError ? { reconcileError } : {}),
      ...(paused ? { paused } : {}),
    },
  }
  const footer = "Snippets are excerpts; confirm exact claims with read or grep."
  const header = clipBytes(
    [
      `Searched ${result.root}: ${result.hits.length} ${result.hits.length === 1 ? "result" : "results"}, ${result.method} ranking.`,
      `Index ${result.coverage.state}: ${status.files} files, ${status.chunks} chunks${embeddings ? `, ${embeddings.embedded} embedded, ${embeddings.pending} pending, ${embeddings.failed} failed` : ""}; watch ${result.coverage.watch}.`,
      ...notes(detailed),
    ].join("\n"),
    maxBytes - Buffer.byteLength(footer) - 2,
  )
  const lines = [header]
  const shown: Array<Output["results"][number]> = []
  // Room for the omission notice, so a cut list still ends inside the limit.
  let bytes = Buffer.byteLength(header) + Buffer.byteLength(footer) + 2 + 120
  for (const hit of result.hits) {
    const where = locate(hit.path)
    const snippet = TextBoundary.head(hit.text, SNIPPET_LENGTH)
    const block = [
      "",
      `${where.display}:${hit.startLine}-${hit.endLine} (score ${hit.score.toFixed(3)})`,
      ...snippet
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `  ${line}`),
      ...(snippet.length < hit.text.length ? ["  ..."] : []),
    ]
    const size = block.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    if (bytes + size > maxBytes) break
    bytes += size
    lines.push(...block)
    shown.push({ path: where.path, startLine: hit.startLine, endLine: hit.endLine, score: hit.score, snippet })
  }
  const omitted = result.hits.length - shown.length
  if (omitted > 0) lines.push("", `(${omitted} more results omitted to fit the output limit; use a smaller limit.)`)
  lines.push("", footer)
  const output: Output = {
    root: result.root,
    method: result.method,
    ...(reason ? { reason } : {}),
    coverage: {
      state: result.coverage.state,
      watch: result.coverage.watch,
      scan: status.scan,
      ...(status.scanError ? { scanError: status.scanError } : {}),
      ...(reconcileError ? { reconcileError } : {}),
      files: status.files,
      chunks: status.chunks,
      unreadable: status.unreadable,
      ...(embeddings ? { embeddings } : {}),
      ...(paused ? { paused } : {}),
      ...(result.coverage.reused ? { reusedScanAgeMs: Math.round(result.coverage.reused.ageMs) } : {}),
    },
    results: shown,
    omitted,
  }
  return {
    output,
    content: clipBytes(lines.join("\n"), maxBytes),
    metadata: { results: shown.length, omitted, method: result.method, coverage: result.coverage.state },
  }
}

const notes = (result: RepoSearch.Result) => {
  const status = result.coverage.status
  return [
    ...(result.coverage.state === "warming"
      ? ["Indexing is still running; results cover only the files indexed so far."]
      : []),
    ...(result.coverage.state === "partial"
      ? [
          `The last scan was partial (${status.scanError ?? "unknown error"}); some files may be missing or out of date.`,
        ]
      : []),
    ...(result.coverage.reconcileError
      ? [
          `The last reconciliation failed (${result.coverage.reconcileError}); changes made since the last scan may be missing.`,
        ]
      : []),
    ...(result.coverage.state === "stale" && result.coverage.watch !== "watching"
      ? ["No live file watch: changes made since the last scan may be missing."]
      : []),
    ...(status.unreadable > 0 ? [`${status.unreadable} files could not be read and keep their previous content.`] : []),
    ...(result.method === "lexical" && result.reason ? [`Lexical ranking only: ${result.reason}.`] : []),
    ...(result.method === "partial-hybrid" ? ["Some files are not embedded yet and rank by keywords only."] : []),
    ...(result.coverage.paused ? [`Background embedding paused: ${result.coverage.paused}.`] : []),
    ...(result.coverage.reused
      ? [
          `Answered from a complete scan ${Math.round(result.coverage.reused.ageMs / 1000)}s old because this directory is large; changes since then may be missing.`,
        ]
      : []),
  ]
}

const clip = (text: string | undefined) =>
  text === undefined || text.length <= DETAIL_LENGTH ? text : `${TextBoundary.head(text, DETAIL_LENGTH)}...`

/** The longest prefix of `text` within `bytes` UTF-8 bytes, never splitting a character. */
const clipBytes = (text: string, bytes: number) => {
  // Header space can be negative when a valid configured limit is smaller than the fixed footer.
  const budget = Math.max(0, bytes)
  if (budget === 0) return ""
  let cut = TextBoundary.head(text, budget)
  // Shrink in proportion to the overshoot; each step removes at least one code unit.
  for (let size = Buffer.byteLength(cut); size > budget; size = Buffer.byteLength(cut))
    cut = TextBoundary.head(cut, Math.min(cut.length - 1, Math.floor((cut.length * budget) / size)))
  return cut
}
